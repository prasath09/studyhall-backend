'use strict';

/**
 * Wayforward Study Centre Node.js API (migration foundation)
 *
 * Requires the MySQL tables from schema.sql. This server currently ports the
 * public registration, staff registration review/approval, daily walk-in,
 * public payment receipt and printable application APIs.
 *
 * Frontend calls use POST /api/rpc with { method, args }.
 */

require('dotenv').config();

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const {createStaffAuth,isPublicRpc}=require('./staff-auth');

let waAdminWorkspaceInstance;
function waAdminWorkspace(){return waAdminWorkspaceInstance ||= require("./wa-admin-workspace").createWorkspace({pool,normalize:whatsappPhoneE164,allowed:whatsappRecipientAllowed,formatTime:formatDateTimeForWeb,branches:getActiveBranches,day:dateKeyInZone});}
let waOpsInstance;
function waOps(){return waOpsInstance ||= require('./wa-operations').createOperations({pool,send:sendWhatsAppSessionMessage,notify:sendWhatsAppSafely,branches:getActiveBranches,seats:getAvailableSeats,profile:waVisitorProfile,session:saveWhatsAppSession,day:dateKeyInZone});}
const app = express();
const staffAuth=createStaffAuth({username:process.env.STUDYHALL_ADMIN_USERNAME,password:process.env.STUDYHALL_ADMIN_PASSWORD});
const backgroundJobs=String(process.env.STUDYHALL_BACKGROUND_JOBS||'false').toLowerCase()==='true';
const whatsappWebhooksEnabled=String(process.env.STUDYHALL_WHATSAPP_WEBHOOKS||'false').toLowerCase()==='true';
const PORT = Number(process.env.PORT || 3000);
const ORG_NAME = process.env.ORGANISATION_NAME || 'Wayforward Study Centre';
const DAILY_FEE = Number(process.env.DAILY_WALKIN_FEE || 75);
const DEFAULT_MONTHLY_FEE = Number(process.env.DEFAULT_MONTHLY_FEE || 1800);
const DEFAULT_DEPOSIT = Number(process.env.DEFAULT_REFUNDABLE_DEPOSIT || 1000);
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || './private_uploads');
const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || './private_backups');
// Authenticated staging build: keep a private persistent file-signing/encryption secret.
const stagingMode = String(process.env.WHATSAPP_MODE || 'test').trim().toLowerCase();
if (stagingMode !== 'test') {
  throw new Error('v1.16.3 staging requires WHATSAPP_MODE=test.');
}
process.env.WHATSAPP_MODE = stagingMode;
console.log('Studyhall staging mode: test (recipient allowlist enforced)');
function loadLocalFileSecret() {
  const disk = require('node:fs');
  const dir = path.resolve(process.env.STUDYHALL_LOCAL_STATE_DIR || './private_state');
  disk.mkdirSync(dir, {recursive:true, mode:0o700});
  const file = path.join(dir, 'file-secret');
  const configured = String(process.env.FILE_URL_SECRET || '');
  try {
    const saved = disk.readFileSync(file,'utf8').trim();
    if (saved.length < 32) throw new Error('Invalid persisted file secret');
    if (configured && configured !== saved) throw new Error('Existing file secret differs from configured secret; restore matching state before starting.');
    return saved;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const secret = configured || crypto.randomBytes(32).toString('hex');
  if(secret.length < 32) throw new Error('Existing file secret must have at least 32 characters');
  try { disk.writeFileSync(file,secret,{flag:'wx',mode:0o600}); } catch(e) { if(e.code==='EEXIST') return loadLocalFileSecret(); throw e; }
  return secret;
}
const FILE_URL_SECRET = loadLocalFileSecret();
// Separate new link signatures from the old encryption key. Existing encrypted
// documents keep their current key; previously shared signed links must be reissued.
const LINK_SIGNING_SECRET=String(process.env.STUDYHALL_LINK_SIGNING_SECRET||'');
if(LINK_SIGNING_SECRET.length<32||LINK_SIGNING_SECRET===FILE_URL_SECRET||/^(replace|change|your_|example)/i.test(LINK_SIGNING_SECRET))throw new Error('Set a new private STUDYHALL_LINK_SIGNING_SECRET of at least 32 characters, distinct from FILE_URL_SECRET');
const BACKUP_RESTORE_KEY = process.env.BACKUP_RESTORE_KEY || '';
const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
let restoreInProgress = false;
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
const TZ = process.env.APP_TIME_ZONE || 'Asia/Kolkata';
const WHATSAPP_ACCESS_TOKEN = String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
const WHATSAPP_PHONE_NUMBER_ID = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
const WHATSAPP_BUSINESS_ACCOUNT_ID = String(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
const WHATSAPP_VERIFY_TOKEN = String(process.env.WHATSAPP_VERIFY_TOKEN || '').trim();
const WHATSAPP_APP_SECRET = String(process.env.WHATSAPP_APP_SECRET || '').trim();
const WHATSAPP_GRAPH_VERSION = String(process.env.WHATSAPP_GRAPH_VERSION || 'v23.0').trim();
const WHATSAPP_TEMPLATE_SERVICE_UPDATE = String(process.env.WHATSAPP_TEMPLATE_SERVICE_UPDATE || '').trim();
const WHATSAPP_TEMPLATE_LANGUAGE = String(process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en').trim();
let whatsappSchemaPromise = null;

if (!process.env.DB_HOST || !process.env.DB_USER || !process.env.DB_NAME) {
  throw new Error('Set DB_HOST, DB_USER and DB_NAME in GoDaddy Node.js app environment variables.');
}

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME,
  allowPublicKeyRetrieval: String(process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL || 'true').toLowerCase() === 'true',
  connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT || 20000),
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 8),
  queueLimit: 0,
  timezone: 'Z',
  charset: 'utf8mb4',
  decimalNumbers: true
});

const allowedOrigins = String(process.env.FRONTEND_ORIGINS || '')
  .split(',').map(value => value.trim()).filter(Boolean);
if(!allowedOrigins.length||allowedOrigins.includes('*')||allowedOrigins.some(o=>{try{const u=new URL(o);return u.protocol!=='https:'||u.origin!==o;}catch(_){return true;}}))throw new Error('FRONTEND_ORIGINS must list exact HTTPS origins (no wildcard or paths)');

const WA_INSTANCE = crypto.randomUUID();
const WA_STARTED = new Date().toISOString();
const WA_DIAG_KEY = String(process.env.WHATSAPP_DIAGNOSTICS_KEY || '');
const waEvents = [];
const waCounts = Object.create(null);
const waPaths = ['/api/whatsapp/webhook','/webhook'];
app.use((req,res,next)=>{
  if(waPaths.includes(req.path)) {
    const requestId=crypto.randomUUID();
    res.set('X-Studyhall-Version','1.17.0-rc.3');
    res.set('X-Studyhall-Instance',WA_INSTANCE);
    res.set('X-Studyhall-Request',requestId);
    res.set('Cache-Control','no-store');
    waLog('HTTP_REQUEST',{requestId,method:req.method,path:req.path});
    res.on('finish',()=>waLog('HTTP_RESPONSE',{requestId,method:req.method,path:req.path,status:res.statusCode}));
  }
  next();
});
app.disable('x-powered-by');
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('This frontend origin is not allowed by CORS.'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 600
}));

app.use(express.json({ limit: '9mb', verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
app.use(express.urlencoded({ extended: false, limit: '9mb' }));
// Login/logout/session routes and diagnostics. CORS runs before authentication.
app.post('/api/auth/login',(req,res)=>{
  res.set('Cache-Control','no-store');
  const result=staffAuth.login(req.body?.username,req.body?.password);
  if(result.status!==200)return res.status(result.status).json({success:false,message:result.message});
  return res.json({success:true,token:result.token,expiresAt:result.expiresAt,username:result.username});
});
app.get('/api/auth/session',(req,res)=>{
  res.set('Cache-Control','no-store');
  return staffAuth.verify(req)?res.json({success:true}):res.status(401).json({success:false,message:'Admin login required'});
});
app.post('/api/auth/logout',(req,res)=>{res.set('Cache-Control','no-store');staffAuth.logout(req);return res.json({success:true});});
app.get('/api/whatsapp/diagnostics',(req,res)=>{
  res.set('Cache-Control','no-store');
  if(!staffAuth.verify(req))return res.status(401).json({success:false,message:'Admin login required'});
  return res.json({version:'1.17.0-rc.3',instance:WA_INSTANCE,startedAt:WA_STARTED,storage:'in-memory, current instance only',counts:waCounts,events:waEvents});
});

app.use((_req, res, next) => {
  if (restoreInProgress) return res.status(503).json({ success: false, message: 'A database restore is in progress. Retry after it finishes.' });
  return next();
});

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function cleanText(value, max = 2000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function cleanPhone(value) {
  let phone = String(value == null ? '' : value).replace(/\D/g, '');
  if (phone.length === 12 && phone.startsWith('91')) phone = phone.slice(2);
  return phone;
}

function isIndianMobile(value) {
  return /^[6-9]\d{9}$/.test(value);
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function dateKeyInZone(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function displayDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric'
  }).format(date);
}

function createBusinessId(prefix, branchId) {
  const suffix = `${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  return `${prefix}-${branchId}-${suffix}`;
}

function signFileId(fileId) {
  return crypto.createHmac('sha256', LINK_SIGNING_SECRET).update(fileId).digest('hex');
}

function publicFileUrl(fileId, baseUrl) {
  const base = PUBLIC_BASE_URL || baseUrl || '';
  return `${base}/api/files/${encodeURIComponent(fileId)}?sig=${signFileId(fileId)}`;
}

function refreshStoredUploadLinks(value) {
  if(Array.isArray(value))return value.map(refreshStoredUploadLinks);
  if(!value||typeof value!=='object'||value instanceof Date||Buffer.isBuffer(value))return value;
  for(const [key,item] of Object.entries(value)){
    if(typeof item==='string'&&/^(photoUrl|photo_url|receiptImageUrl|receipt_image_url|aadhaarDocumentUrl|aadhaar_document_url)$/i.test(key)){
      try{const url=new URL(item),hosts=new Set(['s9lghpnkdn.c39.airoapp.ai']);if(PUBLIC_BASE_URL)hosts.add(new URL(PUBLIC_BASE_URL).hostname);
        if(hosts.has(url.hostname)&&/^\/api\/files\/[^/]+$/.test(url.pathname)){
          const id=decodeURIComponent(url.pathname.split('/').pop());
          if(/^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp|pdf)$/i.test(id))value[key]=publicFileUrl(id,PUBLIC_BASE_URL);
        }
      }catch(_){} // Keep external/legacy references intact; never mint links for them.
    }else if(item&&typeof item==='object')value[key]=refreshStoredUploadLinks(item);
  }
  return value;
}

function requestBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  // GoDaddy terminates HTTPS before forwarding to Node. Use the incoming host
  // and HTTPS scheme for signed upload links when no fixed URL is configured.
  const host = cleanText(req.get('host'), 255);
  if (!host || /[\s/\\]/.test(host)) throw new Error('Unable to determine the public API host.');
  return `https://${host}`;
}

function decodeDataUrl(fileData, allowedTypes, maxBytes, label) {
  if (!fileData || !fileData.dataUrl || !fileData.mimeType) return null;
  const mimeType = String(fileData.mimeType).toLowerCase();
  if (!allowedTypes.includes(mimeType)) throw new Error(`${label} file type is not allowed.`);
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(String(fileData.dataUrl));
  if (!match || match[1].toLowerCase() !== mimeType) throw new Error(`${label} upload is invalid.`);
  const buffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  if (!buffer.length) throw new Error(`${label} upload is empty.`);
  if (buffer.length > maxBytes) throw new Error(`${label} must not exceed ${Math.floor(maxBytes / (1024 * 1024))} MB.`);
  return { buffer, mimeType, originalName: cleanText(fileData.fileName, 180) };
}

async function savePrivateUpload(fileData, { allowedTypes, maxBytes, label, prefix, baseUrl }) {
  const decoded = decodeDataUrl(fileData, allowedTypes, maxBytes, label);
  if (!decoded) return { fileId: '', fileUrl: '' };
  if(!validMedia(decoded.buffer,decoded.mimeType))throw new Error(`${label} file content does not match the selected file type.`);
  const extensionByMime = {
    'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp'
  };
  const fileId = `${prefix}-${crypto.randomUUID()}${extensionByMime[decoded.mimeType]}`;
  await fs.mkdir(UPLOAD_DIR, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(UPLOAD_DIR, fileId), decoded.buffer, { flag: 'wx', mode: 0o600 });
  return { fileId, fileUrl: publicFileUrl(fileId, baseUrl) };
}

async function getActiveBranches(connection = pool) {
  const [rows] = await connection.execute(
    `SELECT branch_id AS branchId, branch_name AS branchName, city,
            address, total_seats AS totalSeats,
            monthly_fee AS monthlyFee, refundable_deposit AS refundableDeposit
       FROM branches WHERE status = 'Active' ORDER BY branch_name`
  );
  return rows.map(row => ({
    ...row,
    monthlyFee: Number(row.monthlyFee || DEFAULT_MONTHLY_FEE),
    refundableDeposit: Number(row.refundableDeposit || DEFAULT_DEPOSIT),
    totalSeats: Number(row.totalSeats || 0)
  }));
}

async function getBranch(connection, branchId) {
  const [rows] = await connection.execute(
    `SELECT branch_id AS branchId, branch_name AS branchName, city, address,
            total_seats AS totalSeats, monthly_fee AS monthlyFee,
            refundable_deposit AS refundableDeposit, status
       FROM branches WHERE branch_id = ? LIMIT 1`, [branchId]
  );
  return rows[0] || null;
}

function dateValueKey(value) {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const text = String(value).trim();
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(text);
  return iso ? iso[1] : '';
}

function formatDateForWeb(value) {
  const key = dateValueKey(value);
  if (!key) return '';
  const [year, month, day] = key.split('-');
  return `${day}-${month}-${year}`;
}

function formatDateTimeForWeb(value) {
  if (!value) return '';
  const text = String(value);
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
  let date = value instanceof Date ? value : new Date(hasZone ? text.replace(' ', 'T') : `${text.replace(' ', 'T')}Z`);
  if (Number.isNaN(date.getTime())) return '';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true
  }).formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.day}-${parts.month}-${parts.year} ${parts.hour}:${parts.minute} ${String(parts.dayPeriod || '').toUpperCase()}`;
}

async function updateExpiredMembersForDashboard() {
  const [settings] = await pool.execute(
    `SELECT value FROM app_settings WHERE setting = 'Expiry Grace Period Days' LIMIT 1`
  );
  const parsed = Number(settings[0] ? settings[0].value : 0);
  const graceDays = Number.isInteger(parsed) && parsed >= 0 && parsed <= 30 ? parsed : 0;
  const today = dateKeyInZone();
  await pool.execute(
    `UPDATE members
        SET membership_status = 'Expired', last_updated = UTC_TIMESTAMP()
      WHERE expiry_date IS NOT NULL
        AND COALESCE(membership_status, '') NOT IN ('Terminated', 'Left', 'Expired')
        AND DATE_ADD(expiry_date, INTERVAL ${graceDays} DAY) < ?`,
    [today]
  );
}

async function getDashboardData(branchIdValue) {
  await ensureAdmissionTables();
  const branchId = cleanText(branchIdValue, 40);
  if (!branchId) return { success: false, message: 'Please select a branch.' };
  try {
    await updateExpiredMembersForDashboard();
    const branch = await getBranch(pool, branchId);
    if (!branch) return { success: false, message: 'Selected branch was not found.' };

    const [seatRows] = await pool.execute(
      `SELECT seat_record_id AS seatRecordId, branch_id AS branchId,
              branch_name AS branchName, seat_number AS seatNumber,
              seat_name AS seatName, status, member_id AS memberId,
              student_name AS studentName, mobile_number AS mobileNumber,
              joining_date AS joiningDate, expiry_date AS expiryDate, remarks
         FROM seats WHERE branch_id = ? ORDER BY seat_number`, [branchId]
    );
    const seats = seatRows.map(row => ({
      ...row,
      seatNumber: Number(row.seatNumber || 0),
      status: row.status || 'Available',
      memberId: row.memberId || '', studentName: row.studentName || '',
      mobileNumber: row.mobileNumber || '',
      joiningDate: formatDateForWeb(row.joiningDate),
      expiryDate: formatDateForWeb(row.expiryDate), remarks: row.remarks || ''
    }));

    const todayKey = dateKeyInZone();
    const monthKey = todayKey.slice(0, 7);
    const monthStart = `${monthKey}-01`;
    const [year, month] = monthKey.split('-').map(Number);
    const nextMonth = new Date(Date.UTC(year, month, 1, 12));
    const nextMonthKey = `${nextMonth.getUTCFullYear()}-${String(nextMonth.getUTCMonth() + 1).padStart(2, '0')}`;
    const defaultRenewalStatus = Number(todayKey.slice(8, 10)) >= 20 ? 'Response Pending' : 'Not Open';
    const [intents] = await pool.execute(
      `SELECT member_id AS memberId, interest_status AS interestStatus
         FROM renewal_intents WHERE DATE_FORMAT(renewal_month, '%Y-%m') = ?`, [nextMonthKey]
    );
    const renewalStatuses = new Map(intents.map(row => [String(row.memberId || ''), row.interestStatus || 'Response Pending']));
    for (const seat of seats) {
      const occupied = String(seat.status || '').toLowerCase() === 'occupied';
      seat.renewalStatus = occupied && seat.memberId
        ? (renewalStatuses.get(String(seat.memberId)) || defaultRenewalStatus)
        : '';
    }

    const [pendingRows] = await pool.execute(
      `SELECT COUNT(*) AS n FROM registrations
        WHERE branch_id = ? AND status IN ('Pending','Under Review','Payment Pending')`, [branchId]
    );
    const [activeRows] = await pool.execute(
      `SELECT COUNT(*) AS n FROM members WHERE branch_id = ? AND membership_status = 'Active'`, [branchId]
    );
    const [collectionRows] = await pool.execute(
      `SELECT COALESCE(SUM(total_amount), 0) AS total
         FROM payments WHERE branch_id = ? AND DATE_FORMAT(payment_date, '%Y-%m') = ?`, [branchId, monthKey]
    );
    const [operatingCollectionRows] = await pool.execute(
      `SELECT COALESCE(SUM(
          CASE WHEN LOWER(COALESCE(payment_type,'')) LIKE '%refund%'
                 OR (LOWER(COALESCE(payment_type,'')) LIKE '%deposit%'
                     AND COALESCE(monthly_fee,0) = 0)
               THEN 0
               ELSE COALESCE(monthly_fee, 0) + COALESCE(other_amount, 0) END
        ), 0) AS total
         FROM payments WHERE branch_id = ? AND payment_date >= ?
          AND payment_date < DATE_ADD(?, INTERVAL 1 MONTH)`, [branchId, monthStart, monthStart]
    );
    const [dailyCollectionRows] = await pool.execute(
      `SELECT COALESCE(SUM(dailyFee),0) AS total, SUM(approvedVisit) AS n FROM (${dwIncomeSource()}) x WHERE branchId=? AND paymentDate>=? AND paymentDate<DATE_ADD(?, INTERVAL 1 MONTH)`,[branchId,monthStart,monthStart]);
    const [[dailyVisitCount]]=await pool.execute("SELECT COUNT(*) n FROM daily_walk_ins WHERE branch_id=? AND status='Approved' AND visit_date>=? AND visit_date<DATE_ADD(?,INTERVAL 1 MONTH)",[branchId,monthStart,monthStart]);
    const [expenseRows] = await pool.execute(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM expenses
        WHERE branch_id = ? AND status = 'Active' AND expense_date >= ?
          AND expense_date < DATE_ADD(?, INTERVAL 1 MONTH)`, [branchId, monthStart, monthStart]
    );
    const [depositRows] = await pool.execute(
      `SELECT COALESCE(SUM(CASE WHEN COALESCE(d.deposit_status,'') IN ('Forfeited','Adjusted','Closed','Refunded') THEN 0
                ELSE GREATEST(COALESCE(deposit_received,0)
                   - COALESCE(refund_amount,0) - COALESCE(deduction_amount,0), 0) END), 0) AS held,
              COALESCE(SUM(CASE WHEN COALESCE(refund_amount,0) < COALESCE(deposit_received,0)
                                  AND COALESCE(m.membership_status,'') IN ('Terminated','Left')
                                  AND COALESCE(d.deposit_status,'') NOT IN ('Forfeited','Adjusted','Closed','Refunded')
                                THEN GREATEST(COALESCE(deposit_received,0)
                                  - COALESCE(refund_amount,0) - COALESCE(deduction_amount,0), 0)
                                ELSE 0 END), 0) AS returnDue
         FROM deposits d LEFT JOIN members m ON m.branch_id = d.branch_id AND m.member_id = d.member_id
        WHERE d.branch_id = ?`, [branchId]
    );
    const countStatus = status => seats.filter(seat => seat.status === status).length;
    return {
      success: true,
      branch: {
        branchId: branch.branchId, branchName: branch.branchName, city: branch.city,
        totalSeats: Number(branch.totalSeats || 0),
        monthlyFee: Number(branch.monthlyFee || DEFAULT_MONTHLY_FEE),
        refundableDeposit: Number(branch.refundableDeposit || DEFAULT_DEPOSIT)
      },
      summary: {
        totalSeats: seats.length,
        occupiedSeats: countStatus('Occupied'),
        availableSeats: countStatus('Available'),
        paymentPendingSeats: countStatus('Payment Pending'),
        reservedSeats: countStatus('Reserved'),
        inactiveSeats: countStatus('Inactive'),
        pendingRegistrations: Number(pendingRows[0].n || 0),
        activeMembers: Number(activeRows[0].n || 0),
        monthlyCollection: Number(collectionRows[0].total || 0),
        monthlyOperatingIncome: Number(operatingCollectionRows[0].total || 0)
          + Number(dailyCollectionRows[0].total || 0),
        monthlyDailyWalkInIncome: Number(dailyCollectionRows[0].total || 0),
        monthlyDailyWalkInCount: Number(dailyVisitCount.n || 0),
        monthlyExpenses: Number(expenseRows[0].total || 0),
        monthlyOperatingSurplus: Number(operatingCollectionRows[0].total || 0)
          + Number(dailyCollectionRows[0].total || 0) - Number(expenseRows[0].total || 0),
        depositsHeld: Number(depositRows[0].held || 0),
        depositsDueForReturn: Number(depositRows[0].returnDue || 0)
      },
      seats
    };
  } catch (error) {
    return { success: false, message: error.message || 'Unable to load dashboard.' };
  }
}

function reportDateRange(filtersValue) {
  const filters = filtersValue || {};
  const fromDate = parseDate(filters.fromDate);
  const toDate = parseDate(filters.toDate);
  if (!fromDate || !toDate) throw new Error('Select valid From Date and To Date.');
  if (fromDate > toDate) throw new Error('From Date cannot be after To Date.');
  const endExclusive = new Date(`${toDate}T00:00:00.000Z`);
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
  return { fromDate, toDate, endExclusive: endExclusive.toISOString().slice(0, 10) };
}

async function getReportsData(scopeValue, filtersValue) {
  await ensureAdmissionTables();
  const scope = cleanText(scopeValue, 80);
  const range = reportDateRange(filtersValue);
  let branches;
  if (scope === 'ALL') {
    branches = await getActiveBranches();
  } else {
    const branch = await getBranch(pool, scope);
    if (!branch) throw new Error('Selected branch was not found.');
    branches = [branch];
  }
  const branchIds = branches.map(branch => String(branch.branchId));
  if (!branchIds.length) throw new Error('No active branches were found.');
  const marks = branchIds.map(() => '?').join(',');
  const windowParams = [...branchIds, range.fromDate, range.endExclusive];

  const [paymentRows] = await pool.execute(
    `SELECT p.payment_date AS paymentDate, p.receipt_number AS receiptNumber,
            p.member_id AS memberId, p.student_name AS studentName,
            p.seat_number AS seatNumber, p.payment_type AS paymentType,
            p.monthly_fee AS monthlyFee, p.deposit AS depositAmount,
            p.other_amount AS otherAmount, p.total_amount AS totalAmount,
            p.payment_mode AS paymentMode, p.branch_id AS branchId,
            p.branch_name AS branchName
       FROM payments p WHERE p.branch_id IN (${marks})
        AND p.payment_date >= ? AND p.payment_date < ?
       ORDER BY p.payment_date, p.receipt_number`, windowParams
  );
  const [dailyRows] = await pool.execute(
    `SELECT * FROM (${dwIncomeSource()}) x WHERE branchId IN (${marks}) AND paymentDate>=? AND paymentDate<? ORDER BY paymentDate,studentName`,windowParams);
  const [expenseRows] = await pool.execute(
    `SELECT expense_id AS expenseId, branch_id AS branchId,
            branch_name AS branchName, expense_date AS expenseDate,
            category, description, amount, payment_mode AS paymentMode,
            reference_number AS referenceNumber
       FROM expenses WHERE branch_id IN (${marks}) AND status = 'Active'
        AND expense_date >= ? AND expense_date < ? ORDER BY expense_date, expense_id`, windowParams
  );
  const [depositRows] = await pool.execute(
    `SELECT d.deposit_id AS depositId, d.branch_id AS branchId,
            d.branch_name AS branchName, d.member_id AS memberId,
            d.student_name AS studentName, d.seat_number AS seatNumber,
            d.deposit_received AS depositReceived, d.received_date AS receivedDate,
            d.deduction_amount AS deductionAmount, d.refund_amount AS refundAmount,
            d.refund_date AS refundDate, d.refund_mode AS refundMode,
            d.refund_reference AS refundReference, d.deposit_status AS depositStatus
       FROM deposits d WHERE d.branch_id IN (${marks})
        AND ((d.received_date >= ? AND d.received_date < ?)
          OR (d.refund_date >= ? AND d.refund_date < ?))
       ORDER BY COALESCE(d.received_date,d.refund_date), d.deposit_id`,
    [...branchIds, range.fromDate, range.endExclusive, range.fromDate, range.endExclusive]
  );
  const [depositLedgerRows] = await pool.execute(
    `SELECT voucher_number AS voucherNumber, transaction_date AS transactionDate,
            branch_id AS branchId, branch_name AS branchName, member_id AS memberId, student_name AS studentName,
            seat_number AS seatNumber, transaction_type AS transactionType,
            transaction_amount AS transactionAmount, payment_mode AS paymentMode,
            reference_number AS referenceNumber, remarks
       FROM deposit_transactions WHERE branch_id IN (${marks})
        AND transaction_date >= ? AND transaction_date < ?
       ORDER BY transaction_date, voucher_number`, windowParams
  );
  const [heldRows] = await pool.execute(
    `SELECT branch_id AS branchId,
            COALESCE(SUM(CASE WHEN COALESCE(deposit_status,'') IN ('Forfeited','Adjusted','Closed','Refunded') THEN 0
              ELSE GREATEST(COALESCE(deposit_received,0)
              - COALESCE(refund_amount,0) - COALESCE(deduction_amount,0),0) END),0) AS held
       FROM deposits WHERE branch_id IN (${marks}) GROUP BY branch_id`, branchIds
  );
  const [memberRows] = await pool.execute(
    `SELECT branch_id AS branchId, membership_status AS membershipStatus, COUNT(*) AS count
       FROM members WHERE branch_id IN (${marks}) GROUP BY branch_id, membership_status`, branchIds
  );
  const [renewalRows] = await pool.execute(
    `SELECT branch_id AS branchId, interest_status AS interestStatus, COUNT(*) AS count
       FROM renewal_intents WHERE branch_id IN (${marks})
        AND renewal_month >= ? AND renewal_month < ?
       GROUP BY branch_id, interest_status`, [...branchIds, range.fromDate, range.endExclusive]
  );
  const [seatRows] = await pool.execute(
    `SELECT branch_id AS branchId, status, COUNT(*) AS count
       FROM seats WHERE branch_id IN (${marks}) GROUP BY branch_id, status`, branchIds
  );

  const payments = paymentRows.map(row => {
    const type = String(row.paymentType || '').toLowerCase();
    const isDepositOnly = type.includes('deposit') && !type.includes('subscription');
    const isRefund = type.includes('refund') || type.includes('return');
    const monthlyFee = Number(row.monthlyFee || 0);
    const depositAmount = Number(row.depositAmount || 0);
    const otherAmount = Number(row.otherAmount || 0);
    const incomeAmount = isRefund ? 0 : (isDepositOnly ? otherAmount : monthlyFee + otherAmount);
    return {
      branchId: String(row.branchId), branchName: row.branchName || '',
      date: formatDateForWeb(row.paymentDate), dateKey: dateValueKey(row.paymentDate),
      receiptNumber: row.receiptNumber || '', memberId: row.memberId || '',
      studentName: row.studentName || '', seatNumber: row.seatNumber || '',
      paymentType: row.paymentType || 'Subscription', paymentMode: row.paymentMode || '',
      incomeAmount, subscriptionIncome: isDepositOnly || isRefund ? 0 : monthlyFee,
      otherIncome: isRefund ? 0 : otherAmount, depositAmount,
      totalAmount: Number(row.totalAmount || incomeAmount + depositAmount)
    };
  });
  await subEnsure();const [feeRefundRows]=await pool.execute(`SELECT * FROM fee_refunds WHERE branch_id IN (${marks}) AND refund_date>=? AND refund_date<?`,windowParams);
  for(const r of feeRefundRows){const d=typeof r.details==='string'?JSON.parse(r.details):r.details;const a=-Number(r.amount);payments.push({branchId:r.branch_id,branchName:d.branch,date:formatDateForWeb(r.refund_date),dateKey:dateValueKey(r.refund_date),receiptNumber:r.voucher_number,memberId:r.member_id,studentName:d.student,seatNumber:d.seat,paymentType:'Membership Fee Refund',paymentMode:r.mode,incomeAmount:a,subscriptionIncome:a,otherIncome:0,depositAmount:0,totalAmount:a});}
  const daily = dailyRows.map(row => ({
    branchId: String(row.branchId), branchName: row.branchName || '',
    date: formatDateForWeb(row.paymentDate), dateKey: dateValueKey(row.paymentDate),
    receiptNumber: row.receiptNumber || row.applicationId || '', memberId: '', studentName: row.studentName || '',
    seatNumber: row.seatNumber || '', paymentType: 'Daily Walk-in', paymentMode: row.paymentMode || '',
    incomeAmount: Number(row.dailyFee || DAILY_FEE), subscriptionIncome: 0,
    dailyIncome: Number(row.dailyFee || DAILY_FEE), otherIncome: 0, depositAmount: 0,
    totalAmount: Number(row.dailyFee || DAILY_FEE)
  }));
  const collections = [...payments, ...daily].sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  const expenses = expenseRows.map(row => ({
    branchId: String(row.branchId), branchName: row.branchName || '',
    date: formatDateForWeb(row.expenseDate), dateKey: dateValueKey(row.expenseDate),
    expenseId: row.expenseId || '', category: row.category || '',
    description: row.description || '', amount: Number(row.amount || 0),
    paymentMode: row.paymentMode || '', referenceNumber: row.referenceNumber || ''
  }));

  const depositTransactions = depositLedgerRows.map(row => {
    const type = String(row.transactionType || 'Deposit Transaction');
    const typeLower = type.toLowerCase();
    const amount = Math.abs(Number(row.transactionAmount || 0));
    const isRefund = typeLower.includes('refund') || typeLower.includes('return');
    const affectsLiability = isRefund || typeLower.includes('receive') || typeLower.includes('collect');
    return {
          branchId: String(row.branchId), branchName: row.branchName || '', dateKey: dateValueKey(row.transactionDate),
      date: formatDateForWeb(row.transactionDate), voucherNumber: row.voucherNumber || '',
      memberId: row.memberId || '', studentName: row.studentName || '',
      seatNumber: row.seatNumber || '', transactionType: type, amount,
      paymentMode: row.paymentMode || '', referenceNumber: row.referenceNumber || '',
      remarks: row.remarks || '', incomeAmount: 0,
      depositAmount: affectsLiability ? (isRefund ? -amount : amount) : 0,
      totalAmount: isRefund ? -amount : amount
    };
  });
  if (!depositLedgerRows.length) {
    for (const row of depositRows) {
      const received = Number(row.depositReceived || 0);
      const refund = Number(row.refundAmount || 0);
      const receivedKey = dateValueKey(row.receivedDate);
      const refundKey = dateValueKey(row.refundDate);
      if (received && receivedKey >= range.fromDate && receivedKey < range.endExclusive) {
        depositTransactions.push({ branchId: String(row.branchId), dateKey: receivedKey, date: formatDateForWeb(row.receivedDate),
          voucherNumber: row.depositId || '', memberId: row.memberId || '', studentName: row.studentName || '',
          seatNumber: row.seatNumber || '', transactionType: 'Deposit Received', amount: received,
          paymentMode: '', referenceNumber: '', remarks: '', incomeAmount: 0, depositAmount: received, totalAmount: received });
      }
      if (refund && refundKey >= range.fromDate && refundKey < range.endExclusive) {
        depositTransactions.push({ branchId: String(row.branchId), dateKey: refundKey, date: formatDateForWeb(row.refundDate),
          voucherNumber: row.depositId || '', memberId: row.memberId || '', studentName: row.studentName || '',
          seatNumber: row.seatNumber || '', transactionType: 'Deposit Refund', amount: refund,
          paymentMode: row.refundMode || '', referenceNumber: row.refundReference || '', remarks: '',
          incomeAmount: 0, depositAmount: -refund, totalAmount: -refund });
      }
    }
  }

  const financial = {
    subscriptionTotal: collections.reduce((sum, row) => sum + row.subscriptionIncome, 0),
    dailyWalkInTotal: collections.reduce((sum, row) => sum + Number(row.dailyIncome || 0), 0),
    otherCollectionTotal: collections.reduce((sum, row) => sum + row.otherIncome, 0),
    depositCollectionTotal: depositTransactions.reduce((sum, row) => sum + Math.max(0, row.depositAmount), 0),
    depositRefundTotal: depositTransactions.reduce((sum, row) => sum + Math.max(0, -row.depositAmount), 0),
    expenseTotal: expenses.reduce((sum, row) => sum + row.amount, 0)
  };
  financial.incomeTotal = financial.subscriptionTotal + financial.dailyWalkInTotal + financial.otherCollectionTotal;
  financial.netOperatingSurplus = financial.incomeTotal - financial.expenseTotal;
  financial.netCashMovement = financial.incomeTotal + financial.depositCollectionTotal
    - financial.depositRefundTotal - financial.expenseTotal;
  financial.collectionTotal = financial.incomeTotal + financial.depositCollectionTotal;

  const paymentModeTotals = {};
  for (const row of payments) {
    const mode = row.paymentMode || 'Not specified';
    paymentModeTotals[mode] = (paymentModeTotals[mode] || 0) + row.incomeAmount;
  }
  for (const row of depositTransactions) {
    if (row.depositAmount <= 0) continue;
    const mode = row.paymentMode || 'Not specified';
    paymentModeTotals[mode] = (paymentModeTotals[mode] || 0) + row.depositAmount;
  }
  const expenseCategoryTotals = {};
  for (const row of expenses) {
    const category = row.category || 'Uncategorised';
    expenseCategoryTotals[category] = (expenseCategoryTotals[category] || 0) + row.amount;
  }
  const depositsHeld = heldRows.reduce((sum, row) => sum + Number(row.held || 0), 0);
  const memberBreakdown = {};
  for (const row of memberRows) {
    const key = row.membershipStatus || 'Unspecified';
    memberBreakdown[key] = (memberBreakdown[key] || 0) + Number(row.count || 0);
  }
  const renewalBreakdown = {};
  for (const row of renewalRows) {
    const key = row.interestStatus || 'Response Pending';
    renewalBreakdown[key] = (renewalBreakdown[key] || 0) + Number(row.count || 0);
  }
  const seatCounts = {};
  for (const row of seatRows) {
    const item = seatCounts[row.branchId] || { total: 0, occupied: 0 };
    const count = Number(row.count || 0);
    item.total += count;
    if (String(row.status || '').toLowerCase() === 'occupied') item.occupied += count;
    seatCounts[row.branchId] = item;
  }
  const monthMap = new Map();
  for (const row of collections) {
    const month = row.dateKey.slice(0, 7);
    if (!month) continue;
    const item = monthMap.get(month) || { month, subscriptionIncome: 0, dailyIncome: 0, otherIncome: 0, depositReceived: 0, expenseTotal: 0, depositRefunded: 0 };
    item.subscriptionIncome += row.subscriptionIncome;
    item.dailyIncome += Number(row.dailyIncome || 0);
    item.otherIncome += row.otherIncome;
    monthMap.set(month, item);
  }
  for (const row of depositTransactions) {
    const month = row.dateKey.slice(0, 7);
    const item = monthMap.get(month) || { month, subscriptionIncome: 0, dailyIncome: 0, otherIncome: 0, depositReceived: 0, expenseTotal: 0, depositRefunded: 0 };
    if (row.depositAmount > 0) item.depositReceived += row.depositAmount;
    else item.depositRefunded += -row.depositAmount;
    monthMap.set(month, item);
  }
  for (const row of expenses) {
    const month = row.dateKey.slice(0, 7);
    const item = monthMap.get(month) || { month, subscriptionIncome: 0, dailyIncome: 0, otherIncome: 0, depositReceived: 0, expenseTotal: 0, depositRefunded: 0 };
    item.expenseTotal += row.amount;
    monthMap.set(month, item);
  }
  const monthWise = [...monthMap.values()].sort((a, b) => a.month.localeCompare(b.month)).map(item => {
    const totalIncome = item.subscriptionIncome + item.dailyIncome + item.otherIncome;
    return { ...item, monthLabel: new Intl.DateTimeFormat('en-IN', { month: 'short', year: 'numeric', timeZone: TZ }).format(new Date(`${item.month}-01T12:00:00Z`)), totalIncome,
      netOperatingSurplus: totalIncome - item.expenseTotal,
      netCashMovement: totalIncome + item.depositReceived - item.expenseTotal - item.depositRefunded };
  });
  const branchWise = branches.map(branch => {
    const items = collections.filter(row => row.branchId === String(branch.branchId));
    const branchExpenses = expenses.filter(row => row.branchId === String(branch.branchId));
    const branchDeposits = depositTransactions.filter(row => row.branchId === String(branch.branchId));
    const subscriptionIncome = items.reduce((sum, row) => sum + row.subscriptionIncome, 0);
    const dailyIncome = items.reduce((sum, row) => sum + Number(row.dailyIncome || 0), 0);
    const otherIncome = items.reduce((sum, row) => sum + row.otherIncome, 0);
    const depositReceived = branchDeposits.reduce((sum, row) => sum + Math.max(0, row.depositAmount), 0);
    const depositRefunded = branchDeposits.reduce((sum, row) => sum + Math.max(0, -row.depositAmount), 0);
    const expenseTotal = branchExpenses.reduce((sum, row) => sum + row.amount, 0);
    const totalIncome = subscriptionIncome + dailyIncome + otherIncome;
    return { branchId: branch.branchId, branchName: branch.branchName, subscriptionIncome, dailyIncome, otherIncome, totalIncome,
      depositReceived, depositRefunded, expenseTotal, netOperatingSurplus: totalIncome - expenseTotal,
      netCashMovement: totalIncome + depositReceived - depositRefunded - expenseTotal };
  });

  const report = {
    success: true,
    period: { fromDate: range.fromDate, toDate: range.toDate },
    financial,
    deposits: { held: depositsHeld },
    seats: Object.values(seatCounts).reduce((acc, item) => ({ total: acc.total + item.total, occupied: acc.occupied + item.occupied }), { total: 0, occupied: 0 }),
    members: memberBreakdown,
    renewals: renewalBreakdown,
    paymentModeTotals,
    expenseCategoryTotals,
    collections,
    expenses,
    depositTransactions,
    monthWise,
    branchWise
  };
  report.seats.occupancyPercent = report.seats.total
    ? Math.round((report.seats.occupied / report.seats.total) * 1000) / 10 : 0;
  return report;
}

async function getLegacyReportsData(branchIdValue, filtersValue) {
  const report = await getReportsData(branchIdValue, filtersValue);
  const financial = report.financial;
  return {
    success: true,
    period: report.period,
    financial: {
      collectionTotal: financial.incomeTotal,
      expenseTotal: financial.expenseTotal,
      netIncome: financial.netOperatingSurplus,
      subscriptionTotal: financial.subscriptionTotal,
      dailyWalkInTotal: financial.dailyWalkInTotal,
      depositCollectionTotal: financial.depositCollectionTotal,
      depositRefundTotal: financial.depositRefundTotal
    },
    seats: report.seats,
    deposits: report.deposits,
    members: report.members,
    renewals: report.renewals,
    paymentModeTotals: report.paymentModeTotals,
    expenseCategoryTotals: report.expenseCategoryTotals,
    collections: report.collections.map(row => ({ ...row, totalAmount: row.totalAmount, date: row.date })),
    expenses: report.expenses,
    depositTransactions: report.depositTransactions
  };
}

async function getPendingRegistrations(branchIdValue) {
  await subEnsure(); await ensureAdmissionTables();
  const branchId = cleanText(branchIdValue, 40);
  if (!branchId) return { success: false, message: 'Please select a branch.' };
  const [rows] = await pool.execute(
    `SELECT application_id AS applicationId, submitted_date AS submittedDate,
            branch_id AS branchId, branch_name AS branchName,
            student_name AS studentName, mobile_number AS mobileNumber,
            alternate_mobile AS alternateMobile, guardian_name AS guardianName,
            address, course_exam AS courseExam, preferred_joining_date AS preferredJoiningDate,
            emergency_contact AS emergencyContact, status, monthly_fee AS monthlyFee,
            deposit_amount AS depositAmount, payment_status AS paymentStatus,
            admin_remarks AS adminRemarks, father_name AS fatherName,
            gender, mail_id AS emailId, aadhaar_number AS aadhaarNumber,
            qualification, referral_source AS referralSource, photo_url AS photoUrl
       FROM registrations
      WHERE branch_id = ? AND status IN ('Pending','Under Review','Payment Pending')
      ORDER BY application_id DESC`, [branchId]
  );
  const [waRows]=await pool.execute(`SELECT r.application_id,r.request_id,r.preferences,r.held_seat,r.joining_date,r.fee_due,r.deposit_due,COALESCE(p.f,0) AS fee_paid,COALESCE(p.d,0) AS deposit_paid FROM wa_admissions r LEFT JOIN (SELECT request_id,SUM(fee_paid) f,SUM(deposit_paid) d FROM wa_admission_receipts WHERE status='Verified' GROUP BY request_id) p ON p.request_id COLLATE utf8mb4_unicode_ci = r.request_id COLLATE utf8mb4_unicode_ci WHERE r.branch_id=? AND r.status='Application Submitted'`,[branchId]);
  const [plans]=await pool.execute('SELECT application_id,declared_end FROM subscription_plans');const planMap=new Map(plans.map(p=>[p.application_id,dateValueKey(p.declared_end)]));
  const waMap=new Map(waRows.map(r=>[r.application_id,{...r,joining_date:dateValueKey(r.joining_date)}]));
  return { success: true, registrations: rows.map(row => ({
    declaredEndDate:planMap.get(row.applicationId)||'',
    whatsappAdmission:waMap.get(row.applicationId)||null,
    ...row,
    submittedDate: formatDateTimeForWeb(row.submittedDate),
    preferredJoiningDate: dateValueKey(row.preferredJoiningDate),
    preferredJoiningDateDisplay: formatDateForWeb(row.preferredJoiningDate),
    alternateMobile: row.alternateMobile || '', guardianName: row.guardianName || '',
    address: row.address || '', emergencyContact: row.emergencyContact || '',
    monthlyFee: Number(row.monthlyFee || 0), depositAmount: Number(row.depositAmount || 0),
    paymentStatus: row.paymentStatus || 'Not Paid', adminRemarks: row.adminRemarks || '',
    fatherName: row.fatherName || '', gender: row.gender || '', emailId: row.emailId || '',
    aadhaarNumber: row.aadhaarNumber || '', qualification: row.qualification || '',
    referralSource: row.referralSource || '', photoUrl: row.photoUrl || ''
  })) };
}

async function createManualRegistration(dataValue) {
  const data = dataValue || {};
  const branchId = cleanText(data.branchId, 40);
  const studentName = cleanText(data.studentName, 100);
  const guardianName = cleanText(data.guardianName, 100);
  const mobile = cleanPhone(data.mobileNumber);
  const alternate = cleanPhone(data.alternateMobile);
  const emergency = cleanPhone(data.emergencyContact);
  const gender = cleanText(data.gender, 20);
  const email = cleanText(data.emailId, 254).toLowerCase();
  const aadhaar = String(data.aadhaarNumber || '').replace(/\D/g, '');
  const joiningDate = parseDate(data.preferredJoiningDate);
  const monthlyFee = Number(data.monthlyFee);
  const deposit = Number(data.depositAmount);
  if (!branchId || !studentName || !guardianName || !cleanText(data.courseExam, 150) || !joiningDate) throw new Error('Complete all required registration fields.');
  if (!isIndianMobile(mobile)) throw new Error('Enter a valid 10-digit mobile number.');
  if (alternate && !isIndianMobile(alternate)) throw new Error('Enter a valid alternate mobile number.');
  if (emergency && !isIndianMobile(emergency)) throw new Error('Enter a valid emergency contact number.');
  if (gender && !['Male', 'Female', 'Transgender'].includes(gender)) throw new Error('Select a valid gender.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.');
  if (aadhaar && !/^\d{12}$/.test(aadhaar)) throw new Error('Enter a valid 12-digit Aadhaar number.');
  if (!Number.isFinite(monthlyFee) || monthlyFee < 0 || !Number.isFinite(deposit) || deposit < 0) throw new Error('Enter valid fee and deposit amounts.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await getBranch(connection, branchId);
    if (!branch || branch.status !== 'Active') throw new Error('The selected branch is not available.');
    const [pending] = await connection.execute(`SELECT application_id FROM registrations WHERE branch_id=? AND mobile_number=? AND status IN ('Pending','Under Review','Payment Pending') LIMIT 1`, [branchId, mobile]);
    if (pending.length) throw new Error('A pending application already exists for this mobile number at this branch.');
    const [existing] = await connection.execute(`SELECT member_id FROM members WHERE branch_id=? AND mobile_number=? AND membership_status NOT IN ('Terminated','Left') LIMIT 1`, [branchId, mobile]);
    if (existing.length) throw new Error(`This mobile number already belongs to member ${existing[0].member_id}.`);
    const applicationId = await nextId(connection, 'registrations', 'application_id', 'APP', branchId);
    const userRemarks = cleanText(data.adminRemarks, 1200);
    const remarks = `[STAFF ENTRY]${userRemarks ? ` ${userRemarks}` : ''}`;
    await connection.execute(
      `INSERT INTO registrations (application_id, submitted_date, branch_id, branch_name, student_name, mobile_number, alternate_mobile, guardian_name, address, course_exam, preferred_joining_date, emergency_contact, status, monthly_fee, deposit_amount, payment_status, admin_remarks, father_name, gender, mail_id, aadhaar_number, qualification, referral_source) VALUES (?, UTC_TIMESTAMP(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, 'Not Paid', ?, ?, ?, ?, ?, ?, ?)`,
      [applicationId, branchId, branch.branchName, studentName, mobile, alternate || null, guardianName, cleanText(data.address, 1000), cleanText(data.courseExam, 150), joiningDate, emergency || null, monthlyFee, deposit, remarks, guardianName, gender || null, email || null, aadhaar || null, cleanText(data.qualification, 250), cleanText(data.referralSource, 200)]);
    await connection.execute(`INSERT INTO audit_logs (log_id, date_and_time, branch_id, action, module, record_id, description, user) VALUES (?, UTC_TIMESTAMP(), ?, 'Created', 'Registration', ?, ?, 'Staff')`, [createBusinessId('LOG', branchId), branchId, applicationId, `Staff entered pending registration for ${studentName}`]);
    await connection.commit();
    return { success: true, applicationId, message: 'Manual registration added to the pending review list.' };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function validateSeatAvailability(branchIdValue, seatValue) {
  const branchId = cleanText(branchIdValue, 40), seatNumber = Number(seatValue);
  if (!branchId || !Number.isInteger(seatNumber) || seatNumber < 1) return { available: false, message: 'Enter a valid seat number.' };
  const [rows] = await pool.execute(`SELECT status FROM seats WHERE branch_id=? AND seat_number=? LIMIT 1`, [branchId, seatNumber]);
  if (!rows.length) return { available: false, message: 'Seat number does not exist for this branch.' };
  if (String(rows[0].status || '').toLowerCase() !== 'available') return { available: false, message: `Seat is ${rows[0].status || 'not available'}.` };
  return { available: true, message: 'Seat is available.' };
}

async function approveRegistration(dataValue) {
  await subEnsure();
  await ensureAdmissionTables();
  const data = dataValue || {};
  const applicationId = cleanText(data.applicationId, 160), seatNumber = Number(data.seatNumber);
  const joiningDate = parseDate(data.joiningDate), feeDate = parseDate(data.subscriptionFeeReceivedDate), depositDate = parseDate(data.depositReceivedDate);
  const paymentMode = cleanText(data.paymentMode, 40), reference = cleanText(data.paymentReference, 160);
  if (!applicationId || !Number.isInteger(seatNumber) || seatNumber < 1 || !joiningDate) throw new Error('Complete seat, joining date, payment dates and payment mode.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [apps] = await connection.execute(`SELECT * FROM registrations WHERE application_id=? FOR UPDATE`, [applicationId]);
    const app = apps[0];
    if (!app || !['Pending','Under Review','Payment Pending'].includes(app.status)) throw new Error('This application is no longer pending review.');
    const [seats] = await connection.execute(`SELECT * FROM seats WHERE branch_id=? AND seat_number=? FOR UPDATE`, [app.branch_id, seatNumber]);
    const [[wa]]=await connection.execute('SELECT * FROM wa_admissions WHERE application_id=? FOR UPDATE',[applicationId]);
    const reserved=wa && seats.length && seats[0].status==='Reserved' && seats[0].remarks===`WA HOLD ${wa.request_id}`;
    if (!seats.length || (!reserved && String(seats[0].status || '').toLowerCase() !== 'available')) throw new Error('That seat is not available for this application.');
    if(wa&&!reserved){if(wa.status!=='Application Submitted'||dateValueKey(wa.joining_date)!==joiningDate||data.confirmSeatChange!==true)throw new Error('Confirm the replacement seat before final approval.');
      const [released]=await connection.execute("UPDATE seats SET status='Available',remarks=NULL WHERE branch_id=? AND seat_number=? AND status='Reserved' AND remarks=?",[app.branch_id,wa.held_seat,`WA HOLD ${wa.request_id}`]);if(!released.affectedRows)throw new Error('Original seat hold is missing. Contact administrator.');
      await connection.execute("UPDATE seats SET status='Reserved',remarks=? WHERE branch_id=? AND seat_number=?",[`WA HOLD ${wa.request_id}`,app.branch_id,seatNumber]);await connection.execute('UPDATE wa_admissions SET held_seat=? WHERE request_id=?',[seatNumber,wa.request_id]);await admissionAudit(connection,wa,'Final Seat Changed',`${wa.held_seat} to ${seatNumber}`);wa.held_seat=seatNumber;
    }
    if(!wa&&(!feeDate||!depositDate||!paymentMode))throw new Error('Complete payment dates and payment mode.');
    const d = new Date(`${joiningDate}T12:00:00Z`), year = d.getUTCFullYear(), month = d.getUTCMonth(), day = d.getUTCDate();
    const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const fee = Math.round((Number(app.monthly_fee || 0) / days * (days - day + 1)) / 10) * 10;
    const expiry = new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
    if(data.declaredEndDate!==undefined)await subCapture(connection,applicationId,data.declaredEndDate,joiningDate);
    if(wa){if(data.confirmWaIdentity!==true)throw new Error('Verify the applicant identity against the original WhatsApp customer before approving.');const result=await admissionFinalize(connection,wa,app,data,seatNumber,joiningDate,expiry,Number(wa.fee_due));await connection.commit();result.whatsappDelivery=await admissionDispatch(`${result.memberId}:documents`).catch(e=>({success:false,status:"Pending delivery",error:e.message}));return result;}
    const memberId = await nextId(connection, 'members', 'member_id', 'MEM', app.branch_id);
    const receipt = await nextId(connection, 'payments', 'receipt_number', 'RCP', app.branch_id);
    const depId = await nextId(connection, 'deposits', 'deposit_id', 'DEP', app.branch_id);
    const voucher = await nextId(connection, 'deposit_transactions', 'voucher_number', 'DVT', app.branch_id);
    const depAmount = Number(app.deposit_amount || 0), total = fee + depAmount;
    const remarks = cleanText(data.adminRemarks, 1500) || app.admin_remarks || '';
    await connection.execute(`INSERT INTO members (member_id,application_id,branch_id,branch_name,student_name,mobile_number,alternate_mobile,guardian_name,address,course_exam,emergency_contact,seat_number,joining_date,expiry_date,monthly_fee,deposit_amount,deposit_status,membership_status,created_date,last_updated,father_name,gender,mail_id,aadhaar_number,qualification,referral_source,photo_url,photo_file_id,deposit_received_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'Held','Active',UTC_TIMESTAMP(),UTC_TIMESTAMP(),?,?,?,?,?,?,?,?,?)`,
      [memberId, applicationId, app.branch_id, app.branch_name, app.student_name, app.mobile_number, app.alternate_mobile, app.guardian_name, app.address, app.course_exam, app.emergency_contact, seatNumber, joiningDate, expiry, Number(app.monthly_fee || 0), depAmount, app.father_name, app.gender, app.mail_id, app.aadhaar_number, app.qualification, app.referral_source, app.photo_url, app.photo_file_id, depositDate]);
    await connection.execute(`UPDATE seats SET status='Occupied',member_id=?,student_name=?,mobile_number=?,joining_date=?,expiry_date=? WHERE branch_id=? AND seat_number=?`, [memberId, app.student_name, app.mobile_number, joiningDate, expiry, app.branch_id, seatNumber]);
    await connection.execute(`UPDATE registrations SET status='Approved',allocated_seat=?,payment_status='Paid',payment_mode=?,payment_reference=?,admin_remarks=?,approved_date=UTC_TIMESTAMP(),member_id=? WHERE application_id=?`, [seatNumber, paymentMode, reference || null, remarks, memberId, applicationId]);
    await connection.execute(`INSERT INTO payments (receipt_number,payment_date,branch_id,branch_name,member_id,student_name,seat_number,payment_type,period_from,period_to,monthly_fee,deposit,other_amount,total_amount,payment_mode,reference_number,remarks,created_date,upload_source) VALUES (?,?,?,?,?, ?,?,'Subscription',?,?,?, ?,0,?,?,?, ?,UTC_TIMESTAMP(),'Admin Registration')`, [receipt, feeDate, app.branch_id, app.branch_name, memberId, app.student_name, seatNumber, joiningDate, expiry, fee, depAmount, total, paymentMode, reference || null, `Initial registration payment; deposit received ${depositDate}`]);
    await connection.execute(`INSERT INTO deposits (deposit_id,branch_id,branch_name,member_id,student_name,seat_number,deposit_received,received_date,deposit_status,deduction_amount,refund_amount,remarks) VALUES (?,?,?,?,?,?,?,?,'Held',0,0,'Initial membership deposit')`, [depId, app.branch_id, app.branch_name, memberId, app.student_name, seatNumber, depAmount, depositDate]);
    await connection.execute(`INSERT INTO deposit_transactions (voucher_number,transaction_date,branch_id,branch_name,member_id,student_name,seat_number,transaction_type,transaction_amount,payment_mode,reference_number,remarks,balance_before,balance_after,created_date,created_by) VALUES (?, ?, ?, ?, ?, ?, ?, 'Deposit Received', ?, ?, ?, 'Initial membership deposit', 0, ?, UTC_TIMESTAMP(), 'Staff')`, [voucher, `${depositDate} 12:00:00`, app.branch_id, app.branch_name, memberId, app.student_name, seatNumber, depAmount, paymentMode, reference || null, depAmount]);
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Approved','Registration',?,?, 'Staff')`, [createBusinessId('LOG', app.branch_id), app.branch_id, applicationId, `Approved as ${memberId}; seat ${seatNumber}; receipt ${receipt}`]);
    await connection.commit();
    await sendWhatsAppSafely({ phone: app.mobile_number, name: app.student_name, eventKey: 'registration_approved',
      message: `Your registration is approved. Member ID: ${memberId}; seat: ${seatNumber}; monthly fee: ₹${fee.toFixed(2)}; refundable deposit received: ₹${depAmount.toFixed(2)}.`, reference: receipt });
    return { success: true, memberId, seatNumber, receiptNumber: receipt, expiryDate: formatDateForWeb(expiry), chargeableDays: days - day + 1, subscriptionFee: fee, depositAmount: depAmount, totalPaid: total };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function rejectRegistration(dataValue) {
  await ensureAdmissionTables();
  const data = dataValue || {}, applicationId = cleanText(data.applicationId, 160), reason = cleanText(data.remarks, 1500);
  if (!applicationId || !reason) throw new Error('A rejection reason is required.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(`SELECT branch_id,status,mobile_number AS mobileNumber,student_name AS studentName FROM registrations WHERE application_id=? FOR UPDATE`, [applicationId]);
    if (!rows.length || !['Pending','Under Review','Payment Pending'].includes(rows[0].status)) throw new Error('This application is no longer pending review.');
    const [[wa]]=await connection.execute('SELECT * FROM wa_admissions WHERE application_id=? FOR UPDATE',[applicationId]);
    if(wa){const [[p]]=await connection.execute("SELECT COUNT(*) n FROM wa_admission_receipts WHERE request_id=? AND status='Verified'",[wa.request_id]);if(p.n)throw new Error('Verified funds exist. Keep the request pending and reconcile/refund the funds with the accounts team before rejection.');await connection.execute("UPDATE seats SET status='Available',remarks=NULL WHERE branch_id=? AND seat_number=? AND status='Reserved' AND remarks=?",[wa.branch_id,wa.held_seat,`WA HOLD ${wa.request_id}`]);await connection.execute("UPDATE wa_admissions SET status='Rejected',active_phone=NULL,held_seat=NULL,form_token=NULL WHERE request_id=?",[wa.request_id]);}
    await connection.execute(`UPDATE registrations SET status='Rejected',admin_remarks=? WHERE application_id=?`, [reason, applicationId]);
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Rejected','Registration',?,?, 'Staff')`, [createBusinessId('LOG', rows[0].branch_id), rows[0].branch_id, applicationId, reason]);
    await connection.commit();
    await sendWhatsAppSafely({ phone: rows[0].mobileNumber, name: rows[0].studentName, eventKey: 'registration_rejected',
      message: `Your registration ${applicationId} was not approved. Please contact the centre for assistance. ${reason}`, reference: applicationId });
    return { success: true, message: 'Registration rejected.' };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function getMembers(branchIdValue, statusFilterValue, searchTextValue) {
  const branchId = cleanText(branchIdValue, 40);
  if (!branchId) return { success: false, message: 'Please select a branch.' };
  const statusFilter = cleanText(statusFilterValue || 'All', 40);
  const search = cleanText(searchTextValue, 200).toLowerCase();
  const monthKey = dateKeyInZone().slice(0, 7);
  const [year, month] = monthKey.split('-').map(Number);
  const monthStart = `${monthKey}-01`;
  const monthEnd = new Date(Date.UTC(year, month, 0, 12)).toISOString().slice(0, 10);
  const monthLabel = new Intl.DateTimeFormat('en-IN', { month: 'short', year: 'numeric', timeZone: TZ })
    .format(new Date(`${monthStart}T12:00:00Z`));
  const [memberRows] = await pool.execute(
    `SELECT member_id AS memberId, application_id AS applicationId,
            branch_id AS branchId, branch_name AS branchName,
            student_name AS studentName, mobile_number AS mobileNumber,
            alternate_mobile AS alternateMobile, guardian_name AS guardianName,
            address, course_exam AS courseExam, emergency_contact AS emergencyContact,
            seat_number AS seatNumber, joining_date AS joiningDate, expiry_date AS expiryDate,
            monthly_fee AS monthlyFee, deposit_amount AS depositAmount,
            deposit_status AS depositStatus, membership_status AS membershipStatus,
            created_date AS createdDate, last_updated AS lastUpdated
       FROM members WHERE branch_id = ? ORDER BY seat_number`, [branchId]
  );
  const [paymentRows] = await pool.execute(
    `SELECT receipt_number AS receiptNumber, payment_date AS paymentDate,
            member_id AS memberId, payment_type AS paymentType,
            period_from AS periodFrom, period_to AS periodTo,
            monthly_fee AS monthlyFee, total_amount AS totalAmount
       FROM payments WHERE monthly_fee > 0
        AND ((period_from<=? AND period_to>=?) OR (period_from IS NULL AND payment_date BETWEEN ? AND ?))
        AND LOWER(COALESCE(payment_type,'')) NOT LIKE '%refund%'`, [monthEnd, monthStart, monthStart, monthEnd]
  );
  const payments = new Map();
  for (const payment of paymentRows) {
    const memberKey = String(payment.memberId || '').trim().toUpperCase();
    if (!memberKey) continue;
    const from = dateValueKey(payment.periodFrom);
    const to = dateValueKey(payment.periodTo);
    const paidDate = dateValueKey(payment.paymentDate);
    const overlaps = from && to ? from <= monthEnd && to >= monthStart
      : paidDate && paidDate >= monthStart && paidDate <= monthEnd;
    if (!overlaps) continue;
    const previous = payments.get(memberKey) || { amount: 0, receiptNumbers: [], latestDate: '', latestPaymentDate: null };
    const monthCount = from && to ? Math.max(1, (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1) : 1;
    previous.amount += Number(payment.monthlyFee || 0) / monthCount;
    previous.receiptNumbers.push(String(payment.receiptNumber || ''));
    if (paidDate >= previous.latestDate) { previous.latestDate = paidDate; previous.latestPaymentDate = payment.paymentDate; }
    payments.set(memberKey, previous);
  }
  await subEnsure();const [plans]=await pool.execute('SELECT application_id,declared_end FROM subscription_plans');const planMap=new Map(plans.map(p=>[p.application_id,dateValueKey(p.declared_end)]));const lead=await subLead();for(const row of memberRows){row.declaredEnd=planMap.get(row.applicationId)||'';if(['Held','Return Due','Initiate Refund'].includes(row.depositStatus)&&Number(row.depositAmount)>0)row.depositStatus=['Left','Terminated'].includes(row.membershipStatus)||(row.declaredEnd&&row.declaredEnd<dateKeyInZone())?'Initiate Refund':'Held';row.displayStatus=subDisplay(row.membershipStatus,dateValueKey(row.expiryDate),row.declaredEnd,dateKeyInZone(),lead);}
  const approvedFees=await approvedFirstMonthFees(pool,monthKey);
  const members = memberRows.filter(row => {
    if(statusFilter&&statusFilter!=='All'&&!row.displayStatus.startsWith(statusFilter))return false;
    if (!search) return true;
    return [row.memberId, row.studentName, row.mobileNumber, row.courseExam, row.seatNumber, row.membershipStatus]
      .join(' ').toLowerCase().includes(search);
  }).map(row => {
    const payment = payments.get(String(row.memberId || '').trim().toUpperCase()) || null;
    const feeDue = approvedFees.get(String(row.memberId)) ?? monthlyBillAmount(monthKey, row.monthlyFee, row.joiningDate);
    const paidAmount = Number(payment?.amount || 0);
    const isCurrentMonthPaid = paidAmount >= feeDue;
    return {
      ...row,
      alternateMobile: row.alternateMobile || '', guardianName: row.guardianName || '',
      address: row.address || '', emergencyContact: row.emergencyContact || '',
      seatNumber: Number(row.seatNumber || 0),
      joiningDate: formatDateForWeb(row.joiningDate), expiryDate: formatDateForWeb(row.expiryDate),
      monthlyFee: Number(row.monthlyFee || 0), depositAmount: Number(row.depositAmount || 0),
      depositStatus: row.depositStatus || '', membershipStatus: row.membershipStatus || '',
      createdDate: formatDateTimeForWeb(row.createdDate), lastUpdated: formatDateTimeForWeb(row.lastUpdated),
      paymentStatus: isCurrentMonthPaid ? 'Paid' : paidAmount > 0 ? 'Partial' : 'Not Paid', paymentMonth: monthLabel,
      currentMonthReceiptNumber: payment ? payment.receiptNumbers.join(', ') : '',
      currentMonthPaymentDate: payment ? formatDateForWeb(payment.latestPaymentDate) : '',
      currentMonthAmount: paidAmount,
      currentMonthRemaining: Math.max(0, feeDue - paidAmount)
    };
  });
  return { success: true, members };
}

async function getMemberEditTransferData(memberIdValue) {
  const memberId = cleanText(memberIdValue, 100);
  if (!memberId) throw new Error('Member ID is required.');
  const [rows] = await pool.execute(`SELECT member_id AS memberId,branch_id AS branchId,branch_name AS branchName,student_name AS studentName,mobile_number AS mobileNumber,alternate_mobile AS alternateMobile,guardian_name AS guardianName,address,course_exam AS courseExam,emergency_contact AS emergencyContact,seat_number AS seatNumber,joining_date AS joiningDate,expiry_date AS expiryDate,monthly_fee AS monthlyFee,membership_status AS membershipStatus FROM members WHERE member_id=? LIMIT 1`, [memberId]);
  if (!rows.length) throw new Error('Member was not found.');
  const member = rows[0];
  return { success: true, member: { ...member, seatNumber: Number(member.seatNumber || 0), joiningDate: formatDateForWeb(member.joiningDate), expiryDate: formatDateForWeb(member.expiryDate), monthlyFee: Number(member.monthlyFee || 0) }, branches: await getActiveBranches() };
}

async function getAvailableSeats(branchIdValue) {
  const branchId = cleanText(branchIdValue, 40);
  if (!branchId) throw new Error('Select a destination branch.');
  const [rows] = await pool.execute(`SELECT seat_number AS seatNumber,seat_name AS seatName FROM seats WHERE branch_id=? AND LOWER(COALESCE(status,''))='available' ORDER BY seat_number`, [branchId]);
  return rows.map(row => ({ seatNumber: Number(row.seatNumber || 0), seatName: row.seatName || '' }));
}

async function updateMemberDetails(dataValue) {
  const data = dataValue || {}, memberId = cleanText(data.memberId, 100);
  const studentName = cleanText(data.studentName, 200), mobile = cleanPhone(data.mobileNumber);
  const alternate = cleanPhone(data.alternateMobile), guardian = cleanText(data.guardianName, 200);
  const address = cleanText(data.address, 4000), course = cleanText(data.courseExam, 160);
  const emergency = cleanPhone(data.emergencyContact), remarks = cleanText(data.remarks, 1500);
  if (!memberId || !studentName || !isIndianMobile(mobile) || (alternate && !isIndianMobile(alternate)) || (emergency && !isIndianMobile(emergency)) || !course) throw new Error('Enter a valid student name, 10-digit mobile number, and course / exam.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(`SELECT * FROM members WHERE member_id=? FOR UPDATE`, [memberId]);
    const member = rows[0];
    if (!member) throw new Error('Member was not found.');
    const [dupes] = await connection.execute(`SELECT member_id FROM members WHERE branch_id=? AND mobile_number=? AND member_id<>? AND membership_status NOT IN ('Terminated','Left') LIMIT 1`, [member.branch_id, mobile, memberId]);
    if (dupes.length) throw new Error(`This mobile number is already assigned to ${dupes[0].member_id} in this branch.`);
    await connection.execute(`UPDATE members SET student_name=?,mobile_number=?,alternate_mobile=?,guardian_name=?,father_name=?,address=?,course_exam=?,emergency_contact=?,last_updated=UTC_TIMESTAMP() WHERE member_id=?`, [studentName, mobile, alternate || null, guardian || null, guardian || null, address || null, course, emergency || null, memberId]);
    if (member.seat_number) await connection.execute(`UPDATE seats SET student_name=?,mobile_number=? WHERE branch_id=? AND seat_number=? AND member_id=?`, [studentName, mobile, member.branch_id, member.seat_number, memberId]);
    await connection.execute(`UPDATE deposits SET student_name=?,seat_number=? WHERE member_id=? AND branch_id=?`, [studentName, member.seat_number, memberId, member.branch_id]);
    await connection.execute(`UPDATE renewal_intents SET student_name=?,mobile_number=?,last_updated=UTC_TIMESTAMP() WHERE member_id=? AND branch_id=?`, [studentName, mobile, memberId, member.branch_id]);
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Updated','Member',?,?, 'Staff')`, [createBusinessId('LOG', member.branch_id), member.branch_id, memberId, `Member details updated.${remarks ? ` Notes: ${remarks}` : ''}`]);
    await connection.commit();
    return { success: true, message: 'Member details updated.' };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function changeMemberStatus(dataValue) {
  await subEnsure(); await ensureAdmissionTables();
  const data = dataValue || {}, memberId = cleanText(data.memberId, 100), nextStatus = cleanText(data.newStatus, 40), remarks = cleanText(data.remarks, 1500);
  const allowed = ['Active','Inactive','Suspended','Terminated','Left','Expired'];
  if (!memberId || !allowed.includes(nextStatus)) throw new Error('Select a valid membership status.');
  if (['Inactive','Suspended','Terminated','Left'].includes(nextStatus) && !remarks) throw new Error('Enter a reason for this membership status change.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(`SELECT * FROM members WHERE member_id=? FOR UPDATE`, [memberId]);
    const member = rows[0];
    if (!member) throw new Error('Member was not found.');
    const previousStatus = member.membership_status || '';
    if (['Terminated','Left'].includes(previousStatus) && nextStatus !== previousStatus) throw new Error('A terminated or departed member cannot be reactivated from this screen. Create a new registration to restore membership.');
    if(['Terminated','Left'].includes(previousStatus)&&previousStatus===nextStatus){await connection.commit();return {success:true,depositStatus:member.deposit_status,message:'Already ended'};}
    if (previousStatus === nextStatus && !(['Terminated','Left'].includes(nextStatus) && member.seat_number)) { await connection.commit(); return { success: true, studentName: member.student_name, previousStatus, newStatus: nextStatus, seatReleased: false, depositStatus: member.deposit_status || 'Not Received', message: 'Membership already has this status.' }; }
    const releaseSeat = ['Terminated','Left'].includes(nextStatus) && Boolean(member.seat_number);
    if (releaseSeat) {
      const [seatRows] = await connection.execute(`SELECT member_id AS memberId,status FROM seats WHERE branch_id=? AND seat_number=? FOR UPDATE`, [member.branch_id, member.seat_number]);
      if (!seatRows.length || String(seatRows[0].memberId || '') !== memberId || String(seatRows[0].status || '').toLowerCase() !== 'occupied') throw new Error('The member seat allocation does not match the seat register. Resolve the seat mismatch before closing this membership.');
      await connection.execute(`UPDATE seats SET status='Available',member_id=NULL,student_name=NULL,mobile_number=NULL,joining_date=NULL,expiry_date=NULL,remarks=? WHERE branch_id=? AND seat_number=? AND member_id=?`, [`Released from ${memberId}: ${remarks}`, member.branch_id, member.seat_number, memberId]);
      await connection.execute(`UPDATE members SET membership_status=?,seat_number=NULL,last_updated=UTC_TIMESTAMP() WHERE member_id=?`, [nextStatus, memberId]);
    } else {
      await connection.execute(`UPDATE members SET membership_status=?,last_updated=UTC_TIMESTAMP() WHERE member_id=?`, [nextStatus, memberId]);
    }
    let depositStatus = member.deposit_status || 'Not Received';
    if (['Terminated','Left'].includes(nextStatus)) {
      const [depositRows] = await connection.execute(`SELECT COALESCE(SUM(deposit_received),0) AS received,COALESCE(SUM(refund_amount),0) AS refunded,COALESCE(SUM(deduction_amount),0) AS deducted FROM deposits WHERE member_id=?`, [memberId]);
      if (Number(depositRows[0]?.received || 0) - Number(depositRows[0]?.refunded || 0) - Number(depositRows[0]?.deducted || 0) > 0.005) depositStatus = 'Return Due';
    }
    if(['Terminated','Left'].includes(nextStatus)){
      if(member.application_id)await connection.execute("INSERT INTO subscription_plans(application_id,actual_end,exit_state) VALUES (?,?,'Closed') ON DUPLICATE KEY UPDATE actual_end=VALUES(actual_end),exit_state='Closed'",[member.application_id,dateKeyInZone()]);
      if(depositStatus==='Return Due'){depositStatus=member.deposit_status==='Partially Refunded'?'Partially Refunded':'Initiate Refund';await connection.execute('UPDATE members SET deposit_status=? WHERE member_id=?',[depositStatus,memberId]);await connection.execute('UPDATE deposits SET deposit_status=? WHERE member_id=?',[depositStatus,memberId]);}
    }
    if(['Inactive','Suspended','Terminated','Left'].includes(nextStatus)){
      await connection.execute("UPDATE fee_reminders SET delivery_status='Skipped',remarks='Membership status changed' WHERE member_id=? AND delivery_status='Queued'",[memberId]);
      await connection.execute("UPDATE wa_member_payments SET status='Cancelled',active_key=NULL,reason='Membership status changed' WHERE member_id=? AND status IN ('Offered','Awaiting UPI')",[memberId]);
      await connection.execute("UPDATE wa_admission_outbox SET status='Cancelled' WHERE reference_id=? AND status='Pending' AND event_key IN ('document_reminder','subscription_confirmation')",[memberId]);
    }
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Status Changed','Member',?,?, 'Staff')`, [createBusinessId('LOG', member.branch_id), member.branch_id, memberId, `${previousStatus} → ${nextStatus}; seat ${releaseSeat ? `${member.seat_number} released` : 'retained'}; ${remarks || 'No remarks'}`]);
    await connection.commit();
    await sendWhatsAppSafely({ phone: member.mobile_number, name: member.student_name, eventKey: 'membership_status',
      message: `Your membership status was updated to ${['Left','Terminated'].includes(nextStatus)?'Ended':nextStatus}.${releaseSeat ? ' Your seat allocation has been released.' : ''}${['Initiate Refund','Partially Refunded'].includes(depositStatus) ? ' Your refundable deposit return can be reviewed with the centre.' : ''}`,
      reference: memberId });
    return { success: true, studentName: member.student_name, previousStatus, newStatus: nextStatus, seatReleased: releaseSeat, depositStatus, message: 'Membership status updated.' };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function transferMemberSeat(dataValue, studentRequestId=null) {
  const data = dataValue || {}, memberId = cleanText(data.memberId, 100), destinationBranchId = cleanText(data.destinationBranchId, 40);
  const destinationSeatNumber = Number(data.destinationSeatNumber), remarks = cleanText(data.remarks, 1500);
  if (!memberId || !destinationBranchId || !Number.isInteger(destinationSeatNumber) || destinationSeatNumber < 1 || !remarks) throw new Error('Select a destination branch and seat and enter a reason.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(`SELECT * FROM members WHERE member_id=? FOR UPDATE`, [memberId]);
    const member = rows[0];
    if (!member) throw new Error('Member was not found.');
    if(studentRequestId){
      const [[request]]=await connection.execute('SELECT * FROM wa_student_requests WHERE request_id=? FOR UPDATE',[studentRequestId]);
      if(!request||request.kind!=='Seat Transfer'||!['Pending','In Progress'].includes(request.status)||request.member_id!==memberId||request.phone!==whatsappPhoneE164(member.mobile_number)||String(request.branch_id)!==String(member.branch_id)||Number(request.source_seat)!==Number(member.seat_number)||String(request.target_branch_id)!==destinationBranchId||(request.target_seat!=null&&Number(request.target_seat)!==destinationSeatNumber)||!['Active','Expired'].includes(member.membership_status))throw new Error('Request or current membership changed. Refresh before approval.');
      const [pendingPayment]=await connection.execute("SELECT id FROM wa_member_payments WHERE member_id=? AND status IN ('Awaiting UPI','UPI Review','Cash Review') LIMIT 1 FOR UPDATE",[memberId]);
      if(pendingPayment.length)throw new Error('Complete or reconcile the pending payment before transferring this student.');
    }
    if (['Terminated','Left'].includes(member.membership_status)) throw new Error('A terminated or departed member cannot be transferred.');
    if (!member.seat_number) throw new Error('This member does not have a current seat allocation.');
    if (String(member.branch_id) === destinationBranchId && Number(member.seat_number) === destinationSeatNumber) throw new Error('Choose a different seat.');
    const destinationBranch = await getBranch(connection, destinationBranchId);
    if (!destinationBranch || destinationBranch.status !== 'Active') throw new Error('The destination branch is not active.');
    const [seatRows] = await connection.execute(`SELECT * FROM seats WHERE (branch_id=? AND seat_number=?) OR (branch_id=? AND seat_number=?) ORDER BY branch_id,seat_number FOR UPDATE`, [member.branch_id, member.seat_number, destinationBranchId, destinationSeatNumber]);
    const sourceSeat = seatRows.find(row => String(row.branch_id) === String(member.branch_id) && Number(row.seat_number) === Number(member.seat_number));
    const destinationSeat = seatRows.find(row => String(row.branch_id) === destinationBranchId && Number(row.seat_number) === destinationSeatNumber);
    if (!sourceSeat || String(sourceSeat.member_id || '') !== memberId || String(sourceSeat.status || '').toLowerCase() !== 'occupied') throw new Error('The current seat allocation no longer matches this member. Refresh and try again.');
    if (!destinationSeat || String(destinationSeat.status || '').toLowerCase() !== 'available') throw new Error('The destination seat is no longer available. Refresh the seat list.');
    if(studentRequestId){const [daily]=await connection.execute("SELECT daily_application_id FROM daily_walk_ins WHERE branch_id=? AND seat_number=? AND visit_date=? AND status='Approved' LIMIT 1 FOR UPDATE",[destinationBranchId,destinationSeatNumber,dateKeyInZone()]);if(daily.length)throw new Error('That seat is assigned to a daily visitor today. Choose another available seat.');}
    const sourceBranchId = member.branch_id, sourceBranchName = member.branch_name, oldSeatNumber = Number(member.seat_number);
    await connection.execute(`UPDATE seats SET status='Available',member_id=NULL,student_name=NULL,mobile_number=NULL,joining_date=NULL,expiry_date=NULL,remarks=? WHERE branch_id=? AND seat_number=?`, [`Transferred to ${destinationBranch.branchName} seat ${destinationSeatNumber}: ${remarks}`, sourceBranchId, oldSeatNumber]);
    await connection.execute(`UPDATE seats SET status='Occupied',member_id=?,student_name=?,mobile_number=?,joining_date=?,expiry_date=?,remarks=? WHERE branch_id=? AND seat_number=?`, [memberId, member.student_name, member.mobile_number, member.joining_date, member.expiry_date, `Transferred from ${sourceBranchName} seat ${oldSeatNumber}: ${remarks}`, destinationBranchId, destinationSeatNumber]);
    await connection.execute(`UPDATE members SET branch_id=?,branch_name=?,seat_number=?,last_updated=UTC_TIMESTAMP() WHERE member_id=?`, [destinationBranchId, destinationBranch.branchName, destinationSeatNumber, memberId]);
    await connection.execute(`UPDATE deposits SET branch_id=?,branch_name=?,seat_number=? WHERE member_id=? AND branch_id=?`, [destinationBranchId, destinationBranch.branchName, destinationSeatNumber, memberId, sourceBranchId]);
    await connection.execute(`UPDATE renewal_intents SET branch_id=?,branch_name=?,seat_number=?,last_updated=UTC_TIMESTAMP() WHERE member_id=? AND branch_id=?`, [destinationBranchId, destinationBranch.branchName, destinationSeatNumber, memberId, sourceBranchId]);
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Transferred','Member',?,?, 'Staff')`, [createBusinessId('LOG', sourceBranchId), sourceBranchId, memberId, `${sourceBranchName} seat ${oldSeatNumber} → ${destinationBranch.branchName} seat ${destinationSeatNumber}; ${remarks}`]);
    if(studentRequestId){
      await connection.execute("UPDATE wa_member_payments SET branch_id=? WHERE member_id=? AND status='Offered'",[destinationBranchId,memberId]);
      await connection.execute("UPDATE wa_student_requests SET status='Approved',target_seat=?,staff_note=?,reviewed_at=UTC_TIMESTAMP() WHERE request_id=?",[destinationSeatNumber,remarks,studentRequestId]);
    }
    await connection.commit();
    const delivery=await (studentRequestId?refundNotify:sendWhatsAppSafely)({ phone: member.mobile_number, name: member.student_name, eventKey: 'seat_transfer',
      message: `Your seat allocation has changed from ${sourceBranchName} seat ${oldSeatNumber} to ${destinationBranch.branchName} seat ${destinationSeatNumber}.`, reference: memberId });
    return { success: true, oldBranchName: sourceBranchName, oldSeatNumber, newBranchName: destinationBranch.branchName, newSeatNumber: destinationSeatNumber, ...(studentRequestId?{delivery}:{}), message: 'Member seat / branch allocation updated. Past receipts remain recorded under the branch where they were collected.' };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

function monthBounds(monthValue) {
  const key = String(monthValue || '');
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(key);
  if (!match) throw new Error('Select a valid bill month.');
  const start = `${key}-01`;
  const [year, month] = key.split('-').map(Number);
  const end = new Date(Date.UTC(year, month, 0, 12)).toISOString().slice(0, 10);
  return { key, start, end };
}

function monthlyBillAmount(monthKey, monthlyFee, joiningDateValue) {
  const fee = Number(monthlyFee || 0), joining = dateValueKey(joiningDateValue);
  if (!joining || joining.slice(0, 7) !== monthKey) return fee;
  const [year, month, day] = joining.split('-').map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Math.round((fee / days * (days - day + 1)) / 10) * 10;
}

async function approvedFirstMonthFees(connection,month){
 await ensureAdmissionTables();
 const [rows]=await connection.execute("SELECT member_id,fee_due FROM wa_admissions WHERE status='Completed' AND member_id IS NOT NULL AND DATE_FORMAT(joining_date,'%Y-%m')=?",[month]);
 return new Map(rows.map(r=>[String(r.member_id),Number(r.fee_due)]));
}
async function paymentState(connection, memberId, billMonth, feeValue) {
 const [[approved]]=await connection.execute("SELECT fee_due FROM wa_admissions WHERE member_id=? AND status='Completed' AND DATE_FORMAT(joining_date,'%Y-%m')=?",[memberId,billMonth]);
 if(approved)feeValue=Number(approved.fee_due);
  const { start, end } = monthBounds(billMonth);
  const [rows] = await connection.execute(
    `SELECT receipt_number AS receiptNumber, payment_date AS paymentDate,
            monthly_fee AS amount, payment_mode AS paymentMode, reference_number AS referenceNumber,
            period_from AS periodFrom, period_to AS periodTo
       FROM payments WHERE member_id=? AND monthly_fee>0
        AND period_from<=? AND period_to>=?
        AND LOWER(COALESCE(payment_type,'')) NOT LIKE '%refund%'`, [memberId, start, end]);
  const allocatedRows = rows.map(row => {
    const from = dateValueKey(row.periodFrom), to = dateValueKey(row.periodTo);
    const monthCount = from && to ? Math.max(1, (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1) : 1;
    return { ...row, amount: Number(row.amount || 0) / monthCount };
  });
  const paidAmount = allocatedRows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const dueAmount = Number(feeValue || 0);
  return { rows: allocatedRows, paidAmount, dueAmount, remainingAmount: Math.max(0, dueAmount - paidAmount),
    splitCount: allocatedRows.length, status: paidAmount >= dueAmount ? 'Paid' : paidAmount > 0 ? 'Partial' : 'Not Paid' };
}

async function getPaymentModuleData(branchIdValue, monthValue, criteriaValue, searchValue) {
  const branchId = cleanText(branchIdValue, 40);
  if (!branchId) return { success: false, message: 'Please select a branch.' };
  const bounds = monthBounds(monthValue);
  const criteria = cleanText(criteriaValue || 'All', 30);
  const search = cleanText(searchValue, 200).toLowerCase();
  const [members] = await pool.execute(
    `SELECT member_id AS memberId, student_name AS studentName, mobile_number AS mobileNumber,
            seat_number AS seatNumber, course_exam AS courseExam, monthly_fee AS monthlyFee,
            joining_date AS joiningDate, expiry_date AS expiryDate, membership_status AS membershipStatus
       FROM members WHERE branch_id=? AND membership_status NOT IN ('Terminated','Left')
       ORDER BY seat_number`, [branchId]);
  const [paymentRows] = await pool.execute(
    `SELECT member_id AS memberId, receipt_number AS receiptNumber, payment_date AS paymentDate,
            monthly_fee AS amount, period_from AS periodFrom, period_to AS periodTo
       FROM payments WHERE monthly_fee>0 AND period_from<=? AND period_to>=?
        AND LOWER(COALESCE(payment_type,'')) NOT LIKE '%refund%' ORDER BY payment_date,id`, [bounds.end, bounds.start]);
  const grouped = new Map();
  for (const row of paymentRows) {
    const key = String(row.memberId || '');
    const item = grouped.get(key) || { paid: 0, receipts: [], dates: [] };
    const from = dateValueKey(row.periodFrom), to = dateValueKey(row.periodTo);
    const monthCount = from && to ? Math.max(1, (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1) : 1;
    item.paid += Number(row.amount || 0) / monthCount;
    if (row.receiptNumber) item.receipts.push(row.receiptNumber);
    if (row.paymentDate) item.dates.push(row.paymentDate);
    grouped.set(key, item);
  }
  const label = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: TZ })
    .format(new Date(`${bounds.start}T12:00:00Z`));
  const approvedFees=await approvedFirstMonthFees(pool,bounds.key);
  let result = members.map(member => {
    const payment = grouped.get(String(member.memberId)) || { paid: 0, receipts: [], dates: [] };
    const due = approvedFees.get(String(member.memberId)) ?? monthlyBillAmount(bounds.key, member.monthlyFee, member.joiningDate), paid = payment.paid;
    const paymentStatus = paid >= due ? 'Paid' : paid > 0 ? 'Partial' : 'Not Paid';
    const status = paymentStatus !== 'Paid' && bounds.key < dateKeyInZone().slice(0, 7) ? 'Overdue' : paymentStatus;
    const lastDate = payment.dates.map(dateValueKey).sort().at(-1) || '';
    return { ...member, monthlyFee: due, selectedBillMonthKey: bounds.key, selectedBillMonthLabel: label,
      selectedMonthFee: due, selectedMonthPaid: paid, selectedMonthRemaining: Math.max(0, due - paid),
      selectedMonthSplitCount: payment.receipts.length, paymentStatus: status,
      selectedMonthPaymentDate: formatDateForWeb(lastDate), selectedMonthReceiptNumber: payment.receipts.join(', '),
      selectedMonthLatestReceiptNumber: payment.receipts.at(-1) || '' };
  }).filter(member => {
    if (criteria !== 'All' && criteria !== member.paymentStatus) return false;
    if (!search) return true;
    return [member.memberId, member.studentName, member.mobileNumber, member.courseExam, member.seatNumber].join(' ').toLowerCase().includes(search);
  });
  return { success: true, month: bounds.key, members: result };
}

async function getMemberRenewalData(memberIdValue, monthValue) {
  const memberId = cleanText(memberIdValue, 100);
  if (!memberId) throw new Error('Member ID is required.');
  const [rows] = await pool.execute(
    `SELECT member_id AS memberId, branch_id AS branchId, branch_name AS branchName,
            student_name AS studentName, mobile_number AS mobileNumber, seat_number AS seatNumber,
            monthly_fee AS monthlyFee, joining_date AS joiningDate, expiry_date AS expiryDate, membership_status AS membershipStatus
       FROM members WHERE member_id=? LIMIT 1`, [memberId]);
  if (!rows.length) throw new Error('Member was not found.');
  const member = rows[0];
  const billMonth = monthValue || dateKeyInZone().slice(0, 7);
  const dueAmount = monthlyBillAmount(billMonth, member.monthlyFee, member.joiningDate);
  const state = await paymentState(pool, memberId, billMonth, dueAmount);
  return { success: true, member: { ...member, seatNumber: Number(member.seatNumber || 0),
    monthlyFee: Number(member.monthlyFee || 0), expiryDate: formatDateForWeb(member.expiryDate),
    billMonth, dueAmount: state.dueAmount, paidAmount: state.paidAmount, remainingAmount: state.remainingAmount,
    splitCount: state.splitCount, paymentStatus: state.status } };
}

function monthLabel(monthKey) {
  const [year, month] = String(monthKey).split('-').map(Number);
  return new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: TZ })
    .format(new Date(Date.UTC(year, month - 1, 15, 12)));
}

async function getSubscriptionRenewalIntents(branchIdValue, monthValue) {
  const branchId = cleanText(branchIdValue, 40);
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthValue || '')) ? String(monthValue) : dateKeyInZone().slice(0, 7);
  if (!branchId) throw new Error('Please select a branch.');
  const [year, monthNo] = month.split('-').map(Number);
  const monthStart = `${month}-01`;
  const priorStart = new Date(Date.UTC(year, monthNo - 2, 1, 12)).toISOString().slice(0, 10);
  const [existing] = await pool.execute(`SELECT request_id AS requestId,member_id AS memberId FROM renewal_intents WHERE branch_id=? AND renewal_month=?`, [branchId, monthStart]);
  const known = new Set(existing.map(row => String(row.memberId)));
  const today = dateKeyInZone();
  const openFromDay20 = Number(today.slice(8, 10)) >= 20 && monthStart > today;
  if (openFromDay20) {
    const [candidates] = await pool.execute(`SELECT member_id AS memberId,branch_id AS branchId,branch_name AS branchName,student_name AS studentName,mobile_number AS mobileNumber,seat_number AS seatNumber,expiry_date AS currentExpiry,monthly_fee AS monthlyFee FROM members WHERE branch_id=? AND membership_status IN ('Active','Expired') AND expiry_date>=? AND expiry_date<? ORDER BY seat_number`, [branchId, priorStart, monthStart]);
    for (const member of candidates) {
      if (known.has(String(member.memberId))) continue;
      await pool.execute(`INSERT INTO renewal_intents (request_id,renewal_month,branch_id,branch_name,member_id,student_name,mobile_number,seat_number,current_expiry,monthly_fee,interest_status,response_source,created_date,last_updated) VALUES (?,?,?,?,?,?,?,?,?,?,'Response Pending','System Generated',UTC_TIMESTAMP(),UTC_TIMESTAMP())`, [createBusinessId('RNI', branchId), monthStart, branchId, member.branchName, member.memberId, member.studentName, member.mobileNumber, member.seatNumber, member.currentExpiry, member.monthlyFee]);
      known.add(String(member.memberId));
    }
  }
  const [rows] = await pool.execute(`SELECT r.request_id AS requestId,r.member_id AS memberId,r.student_name AS studentName,r.mobile_number AS mobileNumber,r.seat_number AS seatNumber,r.current_expiry AS currentExpiry,r.renewal_month AS renewalMonth,r.monthly_fee AS monthlyFee,r.interest_status AS interestStatus,r.response_date AS responseDate,r.response_source AS responseSource,r.remarks,m.membership_status AS membershipStatus FROM renewal_intents r LEFT JOIN members m ON m.member_id=r.member_id WHERE r.branch_id=? AND r.renewal_month=? ORDER BY r.seat_number`, [branchId, monthStart]);
  const intents = await Promise.all(rows.map(async row => {
    const state = await paymentState(pool, row.memberId, month, Number(row.monthlyFee || 0));
    const paid = state.status === 'Paid';
    return { ...row, currentExpiry: formatDateForWeb(row.currentExpiry), renewalMonthLabel: monthLabel(month), monthlyFee: Number(row.monthlyFee || 0),
      interestStatus: paid ? 'Renewed' : (row.interestStatus || 'Response Pending'), paymentStatus: paid ? 'Paid' : state.status === 'Partial' ? 'Partial' : 'Pending',
      responseDateInput: row.responseDate ? dateValueKey(row.responseDate) : '', responseDate: row.responseDate ? formatDateTimeForWeb(row.responseDate) : '', remarks: row.remarks || '' };
  }));
  const summary = { responsePending: intents.filter(row => row.interestStatus === 'Response Pending' || row.interestStatus === 'No Response').length,
    interested: intents.filter(row => row.interestStatus === 'Interested to Renew').length,
    notInterested: intents.filter(row => row.interestStatus === 'Not Interested').length,
    renewed: intents.filter(row => row.paymentStatus === 'Paid').length };
  return { success: true, intents, summary, availabilityMessage: openFromDay20 ? `Renewal follow-up list for ${monthLabel(month)}.` : `Renewal follow-up lists are generated from the 20th. ${intents.length ? 'Existing responses are shown.' : ''}` };
}

async function saveSubscriptionRenewalIntent(dataValue) {
  const data = dataValue || {}, requestId = cleanText(data.requestId, 160);
  const status = cleanText(data.interestStatus, 40), responseDate = parseDate(data.responseDate) || dateKeyInZone();
  const source = cleanText(data.responseSource || 'Manual Admin', 160), remarks = cleanText(data.remarks, 1500);
  if (!requestId || !['Response Pending','Interested to Renew','Not Interested','No Response'].includes(status)) throw new Error('Select a valid renewal interest status.');
  const [rows] = await pool.execute(`SELECT branch_id AS branchId,member_id AS memberId FROM renewal_intents WHERE request_id=? LIMIT 1`, [requestId]);
  if (!rows.length) throw new Error('Renewal request was not found. Refresh the list and try again.');
  await pool.execute(`UPDATE renewal_intents SET interest_status=?,response_date=?,response_source=?,remarks=?,last_updated=UTC_TIMESTAMP() WHERE request_id=?`, [status, `${responseDate} 12:00:00`, source, remarks, requestId]);
  await pool.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Updated','Renewal Intent',?,?, 'Staff')`, [createBusinessId('LOG', rows[0].branchId), rows[0].branchId, requestId, `${rows[0].memberId}: renewal interest set to ${status}`]);
  return { success: true, message: 'Renewal interest saved.' };
}

async function expiryGracePeriod() {
  const [rows] = await pool.execute(`SELECT value FROM app_settings WHERE setting IN ('Expiry Grace Period Days','expiry_grace_period_days') ORDER BY CASE setting WHEN 'Expiry Grace Period Days' THEN 0 ELSE 1 END LIMIT 1`);
  const days = Number(rows[0]?.value || 0);
  return Number.isInteger(days) && days >= 0 && days <= 30 ? days : 0;
}

async function getDueExpiryData(branchIdValue) {
  const branchId = cleanText(branchIdValue, 40);
  if (!branchId) throw new Error('Please select a branch.');
  const today = dateKeyInZone(), gracePeriodDays = await expiryGracePeriod();
  const [rows] = await pool.execute(`SELECT member_id AS memberId,student_name AS studentName,mobile_number AS mobileNumber,seat_number AS seatNumber,expiry_date AS expiryDate,membership_status AS membershipStatus FROM members WHERE branch_id=? AND membership_status IN ('Active','Expired') AND expiry_date IS NOT NULL AND expiry_date<=DATE_ADD(?,INTERVAL 15 DAY) ORDER BY expiry_date,seat_number`, [branchId, today]);
  const members = rows.map(row => {
    const expiryKey = dateValueKey(row.expiryDate);
    const daysRemaining = Math.round((Date.parse(`${expiryKey}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
    return { ...row, expiryDate: formatDateForWeb(row.expiryDate), daysRemaining };
  });
  const graceExpired = rows.filter(row => Math.round((Date.parse(`${dateValueKey(row.expiryDate)}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000) < -gracePeriodDays).map(row => row.memberId);
  const newlyExpired = rows.filter(row => row.membershipStatus === 'Active' && graceExpired.includes(row.memberId)).map(row => row.memberId);
  if (newlyExpired.length) await pool.execute(`UPDATE members SET membership_status='Expired',last_updated=UTC_TIMESTAMP() WHERE branch_id=? AND member_id IN (${newlyExpired.map(() => '?').join(',')}) AND membership_status='Active'`, [branchId, ...newlyExpired]);
  for (const row of members) if (graceExpired.includes(row.memberId)) row.membershipStatus = 'Expired';
  return { success: true, members, gracePeriodDays, updatedCount: newlyExpired.length,
    summary: { expiring3Days: members.filter(row => row.daysRemaining >= 0 && row.daysRemaining <= 3).length,
      expiring7Days: members.filter(row => row.daysRemaining >= 0 && row.daysRemaining <= 7).length,
      expiring15Days: members.filter(row => row.daysRemaining >= 0 && row.daysRemaining <= 15).length,
      expired: members.filter(row => row.membershipStatus === 'Expired' || row.daysRemaining < -gracePeriodDays).length } };
}

async function saveExpirySettings(dataValue) {
  const days = Number((dataValue || {}).gracePeriodDays);
  if (!Number.isInteger(days) || days < 0 || days > 30) throw new Error('Grace period must be a whole number from 0 to 30 days.');
  await pool.execute(`INSERT INTO app_settings (setting,value) VALUES ('Expiry Grace Period Days',?) ON DUPLICATE KEY UPDATE value=VALUES(value)`, [String(days)]);
  return { success: true, gracePeriodDays: days };
}

async function generateFeeReminderQueue(branchIdValue) {
  const branchId = cleanText(branchIdValue, 40), today = dateKeyInZone(), month = today.slice(0, 7);
  const params = [today];
  const branchWhere = branchId ? 'AND m.branch_id=?' : '';
  if (branchId) params.push(branchId);
  const [members] = await pool.execute(`SELECT m.member_id AS memberId,m.branch_id AS branchId,m.branch_name AS branchName,m.student_name AS studentName,m.mobile_number AS mobileNumber,m.seat_number AS seatNumber,m.expiry_date AS expiryDate,m.monthly_fee AS monthlyFee,m.joining_date AS joiningDate FROM members m WHERE m.membership_status IN ('Active','Expired') AND m.expiry_date IS NOT NULL AND m.expiry_date<=DATE_ADD(?,INTERVAL 15 DAY) ${branchWhere} ORDER BY m.expiry_date`, params);
  let createdCount = 0;
  for (const member of members) {
    await subEnsure();const [[plan]]=await pool.execute('SELECT p.declared_end FROM subscription_plans p JOIN members m ON m.application_id=p.application_id WHERE m.member_id=?',[member.memberId]);if(plan?.declared_end&&dateValueKey(plan.declared_end)<today)continue;
    const expiryKey = dateValueKey(member.expiryDate);
    const daysRemaining = Math.round((Date.parse(`${expiryKey}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
    const due = monthlyBillAmount(month, Number(member.monthlyFee || 0), member.joiningDate);
    const state = await paymentState(pool, member.memberId, month, due);
    if (state.remainingAmount <= 0.005) continue;
    const type = daysRemaining < 0 ? 'Overdue' : 'Expiry Reminder';
    const [existing] = await pool.execute(`SELECT reminder_id FROM fee_reminders WHERE branch_id=? AND member_id=? AND DATE(reminder_date)=? AND reminder_type=? LIMIT 1`, [member.branchId, member.memberId, today, type]);
    if (existing.length) continue;
    const message = `Hello ${member.studentName}, your Wayforward Study Centre membership expires on ${displayDate(new Date(`${expiryKey}T00:00:00Z`))}. Current fee balance for ${monthLabel(month)} is ₹${state.remainingAmount.toFixed(2)}. Please reply YES to renew or NO if you do not wish to continue.`;
    await pool.execute(`INSERT INTO fee_reminders (reminder_id,reminder_date,branch_id,branch_name,member_id,student_name,mobile_number,seat_number,expiry_date,days_remaining,amount_due,reminder_type,message,delivery_channel,delivery_status,created_date,last_updated) VALUES (?,UTC_TIMESTAMP(),?,?,?,?,?,?,?,?,?,?,?,'WhatsApp','Queued',UTC_TIMESTAMP(),UTC_TIMESTAMP())`, [createBusinessId('FREM', member.branchId), member.branchId, member.branchName, member.memberId, member.studentName, member.mobileNumber, member.seatNumber, expiryKey, Math.max(0, daysRemaining), state.remainingAmount, type, message]);
    createdCount += 1;
  }
  return { success: true, createdCount, message: `${createdCount} reminder(s) added to the WhatsApp follow-up queue. Messages are opened and sent manually from the queue.` };
}

async function getFeeReminders(branchIdValue, statusValue) {
  const branchId = cleanText(branchIdValue, 40), status = cleanText(statusValue || 'All', 40);
  if (!branchId) throw new Error('Please select a branch.');
  const clauses = ['branch_id=?'], params = [branchId];
  if (status !== 'All') { clauses.push('delivery_status=?'); params.push(status); }
  const [rows] = await pool.execute(`SELECT reminder_id AS reminderId,reminder_date AS reminderDate,member_id AS memberId,student_name AS studentName,mobile_number AS mobileNumber,seat_number AS seatNumber,expiry_date AS expiryDate,days_remaining AS daysRemaining,amount_due AS amountDue,reminder_type AS reminderType,message,delivery_channel AS deliveryChannel,delivery_status AS deliveryStatus,sent_date AS sentDate,response,remarks FROM fee_reminders WHERE ${clauses.join(' AND ')} ORDER BY reminder_date DESC,expiry_date,student_name`, params);
  const reminders = rows.map(row => ({ ...row, reminderDate: formatDateTimeForWeb(row.reminderDate), expiryDate: formatDateForWeb(row.expiryDate), daysRemaining: Number(row.daysRemaining || 0), amountDue: Number(row.amountDue || 0), sentDate: row.sentDate ? formatDateTimeForWeb(row.sentDate) : '' }));
  const [all] = await pool.execute(`SELECT delivery_status AS deliveryStatus,COUNT(*) AS count FROM fee_reminders WHERE branch_id=? GROUP BY delivery_status`, [branchId]);
  const counts = Object.fromEntries(all.map(row => [row.deliveryStatus, Number(row.count || 0)]));
  return { success: true, reminders, summary: { queued: counts.Queued || 0, sent: (counts['Sent Manually'] || 0) + (counts['Sent by WhatsApp API'] || 0), skipped: counts.Skipped || 0, total: all.reduce((sum, row) => sum + Number(row.count || 0), 0) } };
}

async function updateFeeReminderStatus(dataValue) {
  const data = dataValue || {}, reminderId = cleanText(data.reminderId, 160), status = cleanText(data.deliveryStatus, 40);
  if (!reminderId || !['Queued','Sent Manually','Sent by WhatsApp API','Skipped','Failed'].includes(status)) throw new Error('Choose a valid reminder status.');
  const [result] = await pool.execute(`UPDATE fee_reminders SET delivery_status=?,sent_date=IF(?='Sent Manually',UTC_TIMESTAMP(),sent_date),response=?,remarks=?,last_updated=UTC_TIMESTAMP() WHERE reminder_id=?`, [status, status, cleanText(data.response, 1000), cleanText(data.remarks, 1500), reminderId]);
  if (!result.affectedRows) throw new Error('Reminder was not found.');
  return { success: true, message: 'Reminder status updated.' };
}

const DEFAULT_EXPENSE_CATEGORIES = ['Rent', 'Electricity', 'Water', 'Internet', 'Maintenance', 'Cleaning', 'Staff Salary', 'Office Supplies', 'Repairs', 'Other'];

async function getExpenseManagementData(branchIdValue, filtersValue) {
  const branchId = cleanText(branchIdValue, 40), filters = filtersValue || {};
  if (!branchId) throw new Error('Please select a branch.');
  const fromDate = parseDate(filters.fromDate), toDate = parseDate(filters.toDate);
  if (fromDate && toDate && fromDate > toDate) throw new Error('From date cannot be after To date.');
  const category = cleanText(filters.category || 'All', 160), status = cleanText(filters.status || 'Active', 40);
  const [rows] = await pool.execute(`SELECT expense_id AS expenseId,branch_id AS branchId,branch_name AS branchName,expense_date AS expenseDate,category,description,amount,payment_mode AS paymentMode,reference_number AS referenceNumber,remarks,status,cancelled_date AS cancelledDate,cancellation_reason AS cancellationReason FROM expenses WHERE branch_id=? ORDER BY expense_date DESC,id DESC`, [branchId]);
  const [categoryRows] = await pool.execute(`SELECT DISTINCT category FROM expenses WHERE branch_id=? AND category IS NOT NULL AND category<>'' ORDER BY category`, [branchId]);
  const categories = [...new Set([...DEFAULT_EXPENSE_CATEGORIES, ...categoryRows.map(row => row.category)])].sort((a, b) => a.localeCompare(b));
  const today = dateKeyInZone(), month = today.slice(0, 7);
  const expenses = rows.map(row => {
    const dateKey = dateValueKey(row.expenseDate);
    return { ...row, expenseDate: formatDateForWeb(row.expenseDate), expenseDateInput: dateKey,
      amount: Number(row.amount || 0), status: row.status || 'Active', remarks: row.remarks || '', cancellationReason: row.cancellationReason || '',
      cancelledDate: row.cancelledDate ? formatDateTimeForWeb(row.cancelledDate) : '' };
  });
  const active = expenses.filter(row => row.status === 'Active');
  const expenseInRange = expenses.filter(row => {
    if (status !== 'All' && row.status !== status) return false;
    if (category !== 'All' && row.category !== category) return false;
    if (fromDate && row.expenseDateInput < fromDate) return false;
    if (toDate && row.expenseDateInput > toDate) return false;
    return true;
  });
  return { success: true, expenses: expenseInRange, categories,
    summary: { today: active.filter(row => row.expenseDateInput === today).reduce((sum, row) => sum + row.amount, 0),
      month: active.filter(row => row.expenseDateInput.slice(0, 7) === month).reduce((sum, row) => sum + row.amount, 0),
      total: expenseInRange.filter(row => row.status === 'Active').reduce((sum, row) => sum + row.amount, 0), count: expenseInRange.length } };
}

async function saveExpense(dataValue) {
  const data = dataValue || {}, expenseId = cleanText(data.expenseId, 160), branchId = cleanText(data.branchId, 40);
  const expenseDate = parseDate(data.expenseDate), category = cleanText(data.category, 160), description = cleanText(data.description, 2000);
  const amount = Number(data.amount), paymentMode = cleanText(data.paymentMode, 40), reference = cleanText(data.referenceNumber, 160), remarks = cleanText(data.remarks, 2000);
  if (!branchId || !expenseDate || !category || !description || !Number.isFinite(amount) || amount <= 0 || !['Cash','UPI','Bank Transfer','Card','Other'].includes(paymentMode)) throw new Error('Complete the expense date, category, description, positive amount and payment mode.');
  const branch = await getBranch(pool, branchId);
  if (!branch) throw new Error('Branch was not found.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    let savedId = expenseId;
    if (expenseId) {
      const [existing] = await connection.execute(`SELECT expense_id AS expenseId,status FROM expenses WHERE expense_id=? AND branch_id=? FOR UPDATE`, [expenseId, branchId]);
      if (!existing.length) throw new Error('Expense was not found in this branch.');
      if (existing[0].status === 'Cancelled') throw new Error('Cancelled expenses cannot be edited.');
      await connection.execute(`UPDATE expenses SET expense_date=?,category=?,description=?,amount=?,payment_mode=?,reference_number=?,remarks=?,last_updated=UTC_TIMESTAMP() WHERE expense_id=? AND branch_id=?`, [expenseDate, category, description, amount, paymentMode, reference || null, remarks || null, expenseId, branchId]);
    } else {
      savedId = createBusinessId('EXP', branchId);
      await connection.execute(`INSERT INTO expenses (expense_id,branch_id,branch_name,expense_date,category,description,amount,payment_mode,reference_number,remarks,created_date,status,last_updated) VALUES (?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(),'Active',UTC_TIMESTAMP())`, [savedId, branchId, branch.branchName, expenseDate, category, description, amount, paymentMode, reference || null, remarks || null]);
    }
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,?, 'Expense',?,?, 'Staff')`, [createBusinessId('LOG', branchId), branchId, expenseId ? 'Updated' : 'Added', savedId, `${category}: ₹${amount.toFixed(2)} by ${paymentMode}${reference ? `; reference ${reference}` : ''}`]);
    await connection.commit();
    return { success: true, expenseId: savedId, message: expenseId ? 'Expense updated.' : 'Expense recorded.' };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function cancelExpense(expenseIdValue, reasonValue) {
  const expenseId = cleanText(expenseIdValue, 160), reason = cleanText(reasonValue, 1500);
  if (!expenseId || !reason) throw new Error('Expense ID and cancellation reason are required.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(`SELECT expense_id AS expenseId,branch_id AS branchId,category,amount,status FROM expenses WHERE expense_id=? FOR UPDATE`, [expenseId]);
    const expense = rows[0];
    if (!expense) throw new Error('Expense was not found.');
    if (expense.status === 'Cancelled') throw new Error('This expense is already cancelled.');
    await connection.execute(`UPDATE expenses SET status='Cancelled',cancelled_date=UTC_TIMESTAMP(),cancellation_reason=?,last_updated=UTC_TIMESTAMP() WHERE expense_id=?`, [reason, expenseId]);
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Cancelled','Expense',?,?, 'Staff')`, [createBusinessId('LOG', expense.branchId), expense.branchId, expenseId, `${expense.category}: ₹${Number(expense.amount || 0).toFixed(2)}; ${reason}`]);
    await connection.commit();
    return { success: true, message: 'Expense cancelled and preserved in the audit trail.' };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

function serializeBackupValue(value) {
  if (value instanceof Date) return { __studyhallType: 'date', value: value.toISOString() };
  if (Buffer.isBuffer(value)) return { __studyhallType: 'buffer', value: value.toString('base64') };
  return value;
}

function restoreBackupValue(value, columnType) {
  if (value && typeof value === 'object' && value.__studyhallType === 'buffer') return Buffer.from(value.value || '', 'base64');
  if (value && typeof value === 'object' && value.__studyhallType === 'date') {
    const dateValue = String(value.value || '');
    if (/^date\b/i.test(columnType)) return dateValue.slice(0, 10);
    return dateValue.replace('T', ' ').slice(0, 19);
  }
  return value;
}

async function captureDatabaseSnapshot() {
  await ensureAdmissionTables();
  await ensureWhatsAppTables();
  const [tableRows] = await pool.query('SHOW TABLES');
  const tables = {};
  for (const row of tableRows) {
    const tableName = String(Object.values(row)[0] || '');
    if (!/^[A-Za-z0-9_]+$/.test(tableName)) throw new Error('A database table has an unsupported name; backup stopped.');
    const [columns] = await pool.query(`SHOW COLUMNS FROM \`${tableName}\``);
    const [rows] = await pool.query(`SELECT * FROM \`${tableName}\``);
    tables[tableName] = { columns: columns.map(column => ({ name: column.Field, type: column.Type })), rows: rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, serializeBackupValue(value)]))) };
  }
  let assets = [];
  try {
    const entries = await fs.readdir(UPLOAD_DIR, { withFileTypes: true });
    assets = await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => ({ name: entry.name, data: (await fs.readFile(path.join(UPLOAD_DIR, entry.name))).toString('base64') })));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { format: 'studyhall-full-backup', formatVersion: 1, createdAt: new Date().toISOString(), database: process.env.DB_NAME, tables, assets };
}

async function saveBackupHistory(connection, item) {
  await connection.execute(`INSERT INTO backup_history (backup_id,backup_date,backup_name,backup_spreadsheet_id,backup_url,backup_type,status,sheet_count,created_by,remarks) VALUES (?,UTC_TIMESTAMP(),?,?,NULL,?,'Completed',?,'Staff',?) ON DUPLICATE KEY UPDATE backup_name=VALUES(backup_name),backup_spreadsheet_id=VALUES(backup_spreadsheet_id),backup_type=VALUES(backup_type),status='Completed',sheet_count=VALUES(sheet_count),remarks=VALUES(remarks)`, [item.backupId, item.backupName, item.fileName, item.backupType, item.tableCount, item.remarks || null]);
}

async function createDatabaseBackup_(remarksValue, backupType = 'Full MySQL + Uploads') {
  await fs.mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 });
  const snapshot = await captureDatabaseSnapshot();
  const compressed = await gzipAsync(Buffer.from(JSON.stringify(snapshot)), { level: 6 });
  if (compressed.length > 300 * 1024 * 1024) throw new Error('The compressed backup exceeds 300 MB. Reduce stored uploads or create the backup directly from the hosting provider.');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/T/, '-').replace(/\.\d{3}Z$/, 'Z');
  const fileName = `backup-${stamp}-${crypto.randomBytes(4).toString('hex')}.json.gz`;
  const filePath = path.join(BACKUP_DIR, fileName);
  await fs.writeFile(filePath, compressed, { flag: 'wx', mode: 0o600 });
  const backupId = createBusinessId('BKP', 'FULL');
  const backupName = `${backupType} ${dateKeyInZone()} ${new Date().toISOString().slice(11, 16)} UTC`;
  const remarks = cleanText(remarksValue, 1500);
  try {
    await saveBackupHistory(pool, { backupId, backupName, fileName, backupType, tableCount: Object.keys(snapshot.tables).length, remarks });
  } catch (error) { await fs.unlink(filePath).catch(() => {}); throw error; }
  return { backupId, backupName, fileName, tableCount: Object.keys(snapshot.tables).length, assetCount: snapshot.assets.length, bytes: compressed.length };
}

async function createDataBackup(remarksValue) {
  const backup = await createDatabaseBackup_(remarksValue);
  return { success: true, ...backup, message: `Full backup created: ${backup.tableCount} database tables and ${backup.assetCount} uploaded file(s). Stored privately on the Studyhall server.` };
}

async function getBackupHistory() {
  const [rows] = await pool.execute(`SELECT backup_id AS backupId,backup_date AS backupDate,backup_name AS backupName,backup_type AS backupType,status,sheet_count AS tableCount,backup_url AS backupUrl,remarks FROM backup_history ORDER BY backup_date DESC,id DESC LIMIT 200`);
  return { success: true, backups: rows.map(row => ({ ...row, backupDate: formatDateTimeForWeb(row.backupDate), sheetCount: Number(row.tableCount || 0), tableCount: Number(row.tableCount || 0), backupUrl: row.backupUrl || '' })) };
}

function validRestoreKey(candidate) {
  const submitted = Buffer.from(String(candidate || ''), 'utf8');
  const expected = Buffer.from(BACKUP_RESTORE_KEY, 'utf8');
  return expected.length >= 32 && submitted.length === expected.length && crypto.timingSafeEqual(submitted, expected);
}

async function restoreDataBackup(backupIdValue, confirmationValue, keyValue) {
  const backupId = cleanText(backupIdValue, 160);
  if (!backupId || String(confirmationValue || '').trim() !== 'RESTORE') throw new Error('Type RESTORE exactly to confirm this operation.');
  if (!validRestoreKey(keyValue)) throw new Error('The backup restore key is missing or incorrect. Configure BACKUP_RESTORE_KEY in the Node app settings.');
  if (restoreInProgress) throw new Error('Another restore is already in progress.');
  restoreInProgress = true;
  let stageDir = '', displacedUploadDir = '', movedOriginal = false, installedTarget = false;
  let connection = null;
  try {
    connection = await pool.getConnection();
    const [history] = await connection.execute(`SELECT backup_name AS backupName,backup_spreadsheet_id AS fileName,backup_type AS backupType FROM backup_history WHERE backup_id=? LIMIT 1`, [backupId]);
    if (!history.length) throw new Error('Backup record was not found. Refresh the history and try again.');
    const fileName = path.basename(String(history[0].fileName || ''));
    if (fileName !== history[0].fileName || !/^backup-[A-Za-z0-9TZ-]+-[a-f0-9]{8}\.json\.gz$/i.test(fileName)) throw new Error('This backup record does not contain a valid private backup file name.');
    const backupPath = path.join(BACKUP_DIR, fileName);
    const fileStat = await fs.stat(backupPath).catch(() => null);
    if (!fileStat || !fileStat.isFile() || fileStat.size > 300 * 1024 * 1024) throw new Error('The private backup file is missing or exceeds the restore size limit.');
    const snapshot = JSON.parse((await gunzipAsync(await fs.readFile(backupPath), { maxOutputLength: 1024 * 1024 * 1024 })).toString('utf8'));
    if (snapshot.format !== 'studyhall-full-backup' || snapshot.formatVersion !== 1 || !snapshot.tables || !Array.isArray(snapshot.assets)) throw new Error('The selected file is not a valid Studyhall full backup.');
    if (snapshot.database !== process.env.DB_NAME) throw new Error('This backup belongs to a different database. Restore it only to its original Studyhall database.');
    const [liveTableRows] = await connection.query('SHOW TABLES');
    const liveTables = liveTableRows.map(row => String(Object.values(row)[0] || '')).sort();
    const savedTables = Object.keys(snapshot.tables).sort();
    if (liveTables.length !== savedTables.length || liveTables.some((name, index) => name !== savedTables[index])) throw new Error('Database tables differ from the selected backup. Restore requires the same schema version.');
    const columnTypes = {};
    for (const tableName of savedTables) {
      if (!/^[A-Za-z0-9_]+$/.test(tableName)) throw new Error('Backup contains an invalid table name.');
      const saved = snapshot.tables[tableName];
      if (!saved || !Array.isArray(saved.columns) || !Array.isArray(saved.rows)) throw new Error(`Backup table ${tableName} is incomplete.`);
      const [liveColumns] = await connection.query(`SHOW COLUMNS FROM \`${tableName}\``);
      const names = liveColumns.map(column => column.Field), savedNames = saved.columns.map(column => column.name);
      if (names.length !== savedNames.length || names.some((name, index) => name !== savedNames[index])) throw new Error(`Columns in ${tableName} differ from the backup. Restore requires a matching schema.`);
      columnTypes[tableName] = Object.fromEntries(liveColumns.map(column => [column.Field, column.Type]));
      if (saved.rows.some(row => !row || Object.keys(row).length !== names.length || names.some(name => !Object.hasOwn(row, name)))) throw new Error(`A row in ${tableName} does not match the saved columns.`);
    }
    const safety = await createDatabaseBackup_(`Automatic safety backup before restoring ${backupId}`, 'Safety Before Restore');
    const safeStamp = crypto.randomBytes(8).toString('hex');
    stageDir = path.join(path.dirname(UPLOAD_DIR), `.studyhall-assets-stage-${safeStamp}`);
    displacedUploadDir = path.join(path.dirname(UPLOAD_DIR), `.studyhall-assets-before-${safeStamp}`);
    await fs.mkdir(stageDir, { recursive: true, mode: 0o700 });
    if (snapshot.assets.length > 10000) throw new Error('Backup contains too many uploaded files to restore safely.');
    let totalAssetBytes = 0;
    for (const asset of snapshot.assets) {
      const name = String(asset.name || '');
      if (!name || name !== path.basename(name) || !/^[A-Za-z0-9._-]+$/.test(name) || typeof asset.data !== 'string') throw new Error('Backup contains an invalid uploaded file entry.');
      const data = Buffer.from(asset.data, 'base64');
      totalAssetBytes += data.length;
      if (totalAssetBytes > 1024 * 1024 * 1024) throw new Error('Backup uploaded files exceed the 1 GB restore limit.');
      await fs.writeFile(path.join(stageDir, name), data, { flag: 'wx', mode: 0o600 });
    }
    await connection.beginTransaction();
    await connection.query('SET FOREIGN_KEY_CHECKS=0');
    for (const tableName of [...savedTables].reverse()) await connection.query(`DELETE FROM \`${tableName}\``);
    for (const tableName of savedTables) {
      const saved = snapshot.tables[tableName], columns = saved.columns.map(column => column.name);
      if (!saved.rows.length) continue;
      const quoted = columns.map(name => `\`${name}\``).join(',');
      const batchSize=tableName==='wa_admission_receipts'||tableName==='wa_student_documents'?1:100;
      for (let offset = 0; offset < saved.rows.length; offset += batchSize) {
        const batch = saved.rows.slice(offset, offset + batchSize);
        const rowMarks = `(${columns.map(() => '?').join(',')})`;
        const sql = `INSERT INTO \`${tableName}\` (${quoted}) VALUES ${batch.map(() => rowMarks).join(',')}`;
        const values = batch.flatMap(row => columns.map(name => restoreBackupValue(row[name], columnTypes[tableName][name])));
        await connection.query(sql, values);
      }
    }
    await saveBackupHistory(connection, { ...safety, backupType: 'Safety Before Restore', remarks: `Created before restoring ${backupId}` });
    await saveBackupHistory(connection, { backupId, backupName: history[0].backupName, fileName, backupType: history[0].backupType, tableCount: savedTables.length, remarks: 'Source backup restored.' });
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),NULL,'Restored','Backup',?,?,'Staff')`, [createBusinessId('LOG', 'SYSTEM'), backupId, `Restored backup ${backupId}; safety backup ${safety.backupId} created first.`]);
    await connection.query('SET FOREIGN_KEY_CHECKS=1');
    try { await fs.rename(UPLOAD_DIR, displacedUploadDir); movedOriginal = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.rename(stageDir, UPLOAD_DIR); stageDir = ''; installedTarget = true;
    await connection.commit();
    if (movedOriginal) await fs.rm(displacedUploadDir, { recursive: true, force: true }).catch(() => {});
    return { success: true, backupId, safetyBackupId: safety.backupId, message: `Backup restored. The automatic safety backup is ${safety.backupId}. Reloading the application will show the restored data.` };
  } catch (error) {
    if (connection) {
      await connection.rollback().catch(() => {});
      await connection.query('SET FOREIGN_KEY_CHECKS=1').catch(() => {});
    }
    if (installedTarget) await fs.rm(UPLOAD_DIR, { recursive: true, force: true }).catch(() => {});
    if (movedOriginal) await fs.rename(displacedUploadDir, UPLOAD_DIR).catch(() => {});
    throw error;
  } finally {
    if (connection) connection.release();
    if (stageDir) await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    restoreInProgress = false;
  }
}

async function renewMembership(dataValue, wpId=null) {
  const data = dataValue || {}, memberId = cleanText(data.memberId, 100);
  const billMonth = cleanText(data.billMonth, 7), paymentDate = parseDate(data.paymentDate);
  const amount = Number(data.paymentAmount), mode = cleanText(data.paymentMode, 40);
  const reference = cleanText(data.paymentReference, 160), remarks = cleanText(data.remarks, 1500);
  if (!memberId || !paymentDate || !mode || !Number.isFinite(amount) || amount <= 0) throw new Error('Enter a valid payment date, amount and mode.');
  const bounds = monthBounds(billMonth);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [members] = await connection.execute(`SELECT * FROM members WHERE member_id=? FOR UPDATE`, [memberId]);
    const member = members[0];
    if (!member) throw new Error('Member was not found.');
    if (['Terminated','Left'].includes(member.membership_status)) throw new Error('This membership is closed.');
    await wpLock(connection,wpId,member,mode,amount,reference,'fee',billMonth);
    const dueAmount = monthlyBillAmount(billMonth, member.monthly_fee, member.joining_date);
    const state = await paymentState(connection, memberId, billMonth, dueAmount);
    if (state.status === 'Paid') throw new Error('This month is already fully paid.');
    if (state.splitCount >= 3) throw new Error('This bill already has three payment parts.');
    if (amount > state.remainingAmount + 0.005) throw new Error(`Amount exceeds the remaining balance of ₹${state.remainingAmount.toFixed(2)}.`);
    if (state.splitCount === 2 && amount + 0.005 < state.remainingAmount) throw new Error('The third payment must clear the remaining balance.');
    const receipt = await nextId(connection, 'payments', 'receipt_number', 'RCP', member.branch_id);
    const completed = amount + state.paidAmount >= state.dueAmount - 0.005;
    const reactivate = Boolean(data.reactivateMember) || member.membership_status === 'Expired';
    await connection.execute(
      `INSERT INTO payments (receipt_number,payment_date,branch_id,branch_name,member_id,student_name,seat_number,payment_type,period_from,period_to,monthly_fee,deposit,other_amount,total_amount,payment_mode,reference_number,remarks,created_date,upload_source) VALUES (?,?,?,?,?,?,?,'Subscription',?,?,?,0,0,?,?,?, ?,UTC_TIMESTAMP(),'Admin Payment')`,
      [receipt, paymentDate, member.branch_id, member.branch_name, memberId, member.student_name, member.seat_number,
        bounds.start, bounds.end, amount, amount, mode, reference || null, remarks || `Part ${state.splitCount + 1} of maximum 3`]);
    if (completed) {
      await connection.execute(`UPDATE members SET expiry_date=GREATEST(COALESCE(expiry_date,?),?), membership_status=IF(?='true','Active',membership_status), last_updated=UTC_TIMESTAMP() WHERE member_id=?`,
        [bounds.end, bounds.end, String(reactivate), memberId]);
      await connection.execute(`UPDATE renewal_intents SET interest_status='Renewed',response_source='Payment Collected',last_updated=UTC_TIMESTAMP() WHERE branch_id=? AND member_id=? AND DATE_FORMAT(renewal_month,'%Y-%m')=?`, [member.branch_id, memberId, billMonth]);
    }
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Collected','Payment',?,?, 'Staff')`,
      [createBusinessId('LOG', member.branch_id), member.branch_id, receipt, `${member.student_name}: ${billMonth} fee part ${state.splitCount + 1}/3, ₹${amount.toFixed(2)}; ${completed ? 'bill paid' : `balance ₹${(state.remainingAmount - amount).toFixed(2)}`}`]);
    await wpFinish(connection,wpId,member,receipt,amount,mode,Math.max(0,state.remainingAmount-amount));
    await connection.commit();
    if(wpId)await admissionDispatch(`WP:${wpId}:approved`).catch(e=>waLog('PAYMENT_DISPATCH_FAILED',{error:waError(e)}));
    else await sendWhatsAppSafely({ phone: member.mobile_number, name: member.student_name, eventKey: 'monthly_payment_received',
      message: `We recorded ₹${amount.toFixed(2)} for ${monthLabel(billMonth)}. Status: ${completed ? 'Paid' : 'Partially Paid'}; remaining balance: ₹${Math.max(0, state.remainingAmount - amount).toFixed(2)}.`, reference: receipt });
    return { success: true, receiptNumber: receipt, paymentStatus: completed ? 'Paid' : 'Partial',
      paidAmount: state.paidAmount + amount, remainingAmount: Math.max(0, state.remainingAmount - amount),
      splitNumber: state.splitCount + 1, message: completed ? 'Monthly fee is fully paid.' : 'Part payment recorded; balance remains due.' };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function getMemberPaymentHistory(memberIdValue) {
  const memberId = cleanText(memberIdValue, 100);
  if (!memberId) throw new Error('Member ID is required.');
  const [rows] = await pool.execute(
    `SELECT receipt_number AS receiptNumber,payment_date AS paymentDate,branch_id AS branchId,
            branch_name AS branchName,member_id AS memberId,student_name AS studentName,
            seat_number AS seatNumber,payment_type AS paymentType,period_from AS periodFrom,
            period_to AS periodTo,monthly_fee AS monthlyFee,deposit AS deposit,
            other_amount AS otherAmount,total_amount AS totalAmount,payment_mode AS paymentMode,
            reference_number AS referenceNumber,remarks,receipt_image_url AS receiptImageUrl
       FROM payments WHERE member_id=? ORDER BY payment_date DESC,id DESC`, [memberId]);
  await subEnsure();const [feeRefunds]=await pool.execute('SELECT details FROM fee_refunds WHERE member_id=? ORDER BY refund_date DESC',[memberId]);const [depositRefunds]=await pool.execute('SELECT details FROM deposit_refund_vouchers WHERE member_id=? ORDER BY created_at DESC',[memberId]);
  return { success: true, refunds:[...feeRefunds,...depositRefunds].map(r=>typeof r.details==='string'?JSON.parse(r.details):r.details), payments: rows.map(row => ({ ...row,
    paymentDate: formatDateForWeb(row.paymentDate), periodFrom: formatDateForWeb(row.periodFrom),
    periodTo: formatDateForWeb(row.periodTo), monthlyFee: Number(row.monthlyFee || 0),
    deposit: Number(row.deposit || 0), otherAmount: Number(row.otherAmount || 0),
    totalAmount: Number(row.totalAmount || 0), paymentMode: row.paymentMode || '' })) };
}

async function getPaymentReceiptQueue(branchIdValue) {
  const branchId = cleanText(branchIdValue, 40);
  if (!branchId) return { success: false, message: 'Please select a branch.' };
  const [rows] = await pool.execute(
    `SELECT r.receipt_upload_id AS uploadId,r.submitted_date AS submittedDate,r.payment_date AS paymentDate,
            r.branch_id AS branchId,r.branch_name AS branchName,r.seat_number AS seatNumber,
            r.member_id AS memberId,r.student_name AS studentName,r.fee_month AS feeMonth,
            r.receipt_image_url AS receiptImageUrl,r.status,r.payment_receipt_number AS paymentReceiptNumber,
            r.admin_remarks AS adminRemarks,r.bill_reference_number AS billReferenceNumber,
            m.monthly_fee AS monthlyFee,m.joining_date AS joiningDate
       FROM payment_receipts r LEFT JOIN members m ON m.member_id=r.member_id
      WHERE r.branch_id=? AND r.status='Pending' ORDER BY r.submitted_date`, [branchId]);
  const receipts = [];
  for (const row of rows) {
    const state = await paymentState(pool, row.memberId, row.feeMonth, monthlyBillAmount(row.feeMonth, row.monthlyFee, row.joiningDate));
    receipts.push({ ...row, submittedDate: formatDateTimeForWeb(row.submittedDate),
      paymentDate: formatDateForWeb(row.paymentDate), alreadyPaid: state.status === 'Paid',
      paidAmount: state.paidAmount, remainingAmount: state.remainingAmount,
      splitCount: state.splitCount, existingReceiptNumber: state.rows.map(item => item.receiptNumber).join(', ') });
  }
  return { success: true, receipts };
}

async function reviewPaymentReceipt(dataValue) {
  const data = dataValue || {}, uploadId = cleanText(data.uploadId, 160);
  const decision = cleanText(data.decision, 20), reference = cleanText(data.billReferenceNumber, 160);
  const amount = Number(data.paymentAmount), remarks = cleanText(data.remarks, 1500);
  if (!uploadId || !['Approved','Rejected'].includes(decision)) throw new Error('Invalid receipt review request.');
  if (decision === 'Approved' && (!reference || !Number.isFinite(amount) || amount <= 0)) throw new Error('Enter the verified payment amount and transaction reference.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [uploads] = await connection.execute(`SELECT * FROM payment_receipts WHERE receipt_upload_id=? FOR UPDATE`, [uploadId]);
    const upload = uploads[0];
    if (!upload || upload.status !== 'Pending') throw new Error('This uploaded receipt is no longer pending verification.');
    let receiptNumber = '';
    if (decision === 'Approved') {
      const [members] = await connection.execute(`SELECT * FROM members WHERE member_id=? FOR UPDATE`, [upload.member_id]);
      const member = members[0];
      if (!member) throw new Error('Member was not found.');
      const state = await paymentState(connection, upload.member_id, upload.fee_month, monthlyBillAmount(upload.fee_month, member.monthly_fee, member.joining_date));
      if (state.status === 'Paid') throw new Error('This bill is already fully paid. Delete the duplicate upload instead.');
      if (state.splitCount >= 3) throw new Error('This bill already has three payment parts.');
      if (amount > state.remainingAmount + 0.005) throw new Error(`Verified amount exceeds balance ₹${state.remainingAmount.toFixed(2)}.`);
      if (state.splitCount === 2 && amount + 0.005 < state.remainingAmount) throw new Error('This must be the final payment part and clear the remaining balance.');
      const bounds = monthBounds(upload.fee_month);
      receiptNumber = await nextId(connection, 'payments', 'receipt_number', 'RCP', upload.branch_id);
      await connection.execute(`INSERT INTO payments (receipt_number,payment_date,branch_id,branch_name,member_id,student_name,seat_number,payment_type,period_from,period_to,monthly_fee,deposit,other_amount,total_amount,payment_mode,reference_number,remarks,created_date,receipt_image_url,receipt_image_file_id,upload_source) VALUES (?,?,?,?,?,?,?,'Subscription',?,?,?,0,0,?,'UPI',?,?,UTC_TIMESTAMP(),?,?, 'Student Upload')`,
        [receiptNumber, upload.payment_date, upload.branch_id, upload.branch_name, upload.member_id, upload.student_name, upload.seat_number, bounds.start, bounds.end, amount, amount, reference, remarks || 'Verified student payment upload', upload.receipt_image_url, upload.receipt_image_file_id]);
      const full = state.paidAmount + amount >= state.dueAmount - 0.005;
      if (full) await connection.execute(`UPDATE members SET expiry_date=GREATEST(COALESCE(expiry_date,?),?),membership_status=IF(membership_status='Expired','Active',membership_status),last_updated=UTC_TIMESTAMP() WHERE member_id=?`, [bounds.end, bounds.end, upload.member_id]);
      if (full) await connection.execute(`UPDATE renewal_intents SET interest_status='Renewed',response_source='Payment Collected',last_updated=UTC_TIMESTAMP() WHERE branch_id=? AND member_id=? AND DATE_FORMAT(renewal_month,'%Y-%m')=?`, [upload.branch_id, upload.member_id, upload.fee_month]);
      await connection.execute(`UPDATE payment_receipts SET status='Approved',reviewed_date=UTC_TIMESTAMP(),payment_receipt_number=?,admin_remarks=?,bill_reference_number=? WHERE receipt_upload_id=?`, [receiptNumber, remarks, reference, uploadId]);
      await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Verified','Payment Receipt',?,?, 'Staff')`, [createBusinessId('LOG', upload.branch_id), upload.branch_id, uploadId, `Verified ₹${amount.toFixed(2)} for ${upload.member_id}/${upload.fee_month} as ${receiptNumber}`]);
    } else {
      await connection.execute(`UPDATE payment_receipts SET status='Rejected',reviewed_date=UTC_TIMESTAMP(),admin_remarks=? WHERE receipt_upload_id=?`, [remarks, uploadId]);
    }
    await connection.commit();
    const [notifyRows] = await pool.execute(`SELECT mobile_number AS mobileNumber,student_name AS studentName,monthly_fee AS monthlyFee,joining_date AS joiningDate FROM members WHERE member_id=? LIMIT 1`, [upload.member_id]);
    if (notifyRows.length) {
      const item = notifyRows[0];
      const current = decision === 'Approved' ? await paymentState(pool, upload.member_id, upload.fee_month, monthlyBillAmount(upload.fee_month, item.monthlyFee, item.joiningDate)) : null;
      await sendWhatsAppSafely({ phone: item.mobileNumber, name: item.studentName,
        eventKey: decision === 'Approved' ? 'payment_upload_approved' : 'payment_upload_rejected',
        message: decision === 'Approved'
          ? `Your receipt was verified. ₹${amount.toFixed(2)} recorded for ${monthLabel(upload.fee_month)}. Status: ${current.status}; remaining balance: ₹${current.remainingAmount.toFixed(2)}.`
          : `Your payment receipt for ${monthLabel(upload.fee_month)} could not be verified. ${remarks || 'Please contact the centre or upload a clear receipt.'}`,
        reference: receiptNumber || uploadId });
    }
    return { success: true, receiptNumber, message: decision === 'Approved' ? 'Payment receipt verified and payment recorded.' : 'Payment receipt rejected.' };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function deletePaymentReceiptUpload(uploadIdValue, remarksValue) {
  const uploadId = cleanText(uploadIdValue, 160), remarks = cleanText(remarksValue, 1500);
  if (!uploadId) throw new Error('Upload ID is required.');
  const [rows] = await pool.execute(`SELECT receipt_upload_id AS uploadId,receipt_image_file_id AS fileId,status FROM payment_receipts WHERE receipt_upload_id=? LIMIT 1`, [uploadId]);
  if (!rows.length || rows[0].status !== 'Pending') throw new Error('Only pending uploaded receipts can be deleted.');
  await pool.execute(`DELETE FROM payment_receipts WHERE receipt_upload_id=?`, [uploadId]);
  if (rows[0].fileId) await fs.unlink(path.join(UPLOAD_DIR, path.basename(rows[0].fileId))).catch(() => {});
  return { success: true, message: 'Uploaded receipt deleted.' };
}

function depositLifecycle(summary,status,end,today,target=0){
  if(summary.availableBalance<=0.005&&summary.originalDeposit>0)return ['Adjusted','Forfeited','Closed'].includes(summary.depositStatus)?'Settled with Deduction':summary.depositStatus;
  if(summary.availableBalance>0.005){if(summary.refundedAmount>0)return 'Partially Refunded';if(['Left','Terminated','Ended'].includes(status)||(end&&end<today))return 'Initiate Refund';if(target>summary.originalDeposit+0.005)return 'Partially Collected';return 'Held';}
  return 'Not Received';
}
function calculateDepositSummary(deposits, transactions) {
  const originalDeposit = deposits.reduce((sum, row) => sum + Number(row.deposit_received || 0), 0);
  const ledger = transactions || [];
  const refundsFromLedger = ledger.filter(row => /refund/i.test(row.transactionType || '')).reduce((sum, row) => sum + Number(row.transactionAmount || 0), 0);
  const adjustedFromLedger = ledger.filter(row => /adjustment/i.test(row.transactionType || '')).reduce((sum, row) => sum + Number(row.transactionAmount || 0), 0);
  const forfeitedFromLedger = ledger.filter(row => /forfeit/i.test(row.transactionType || '')).reduce((sum, row) => sum + Number(row.transactionAmount || 0), 0);
  const refundsFromSummary = deposits.reduce((sum, row) => sum + Number(row.refund_amount || 0), 0);
  const deductionsFromSummary = deposits.reduce((sum, row) => sum + Number(row.deduction_amount || 0), 0);
  const refundedAmount = Math.max(refundsFromLedger, refundsFromSummary);
  const forfeitedAmount = ledger.length ? forfeitedFromLedger : deposits.filter(row => String(row.deposit_status || '').toLowerCase() === 'forfeited').reduce((sum, row) => sum + Number(row.deduction_amount || 0), 0);
  const adjustedAmount = Math.max(adjustedFromLedger, deductionsFromSummary - forfeitedAmount);
  const totalProcessed = refundedAmount + adjustedAmount + forfeitedAmount;
  const availableBalance = Math.max(0, originalDeposit - totalProcessed);
  let depositStatus = 'Not Received';
  if (originalDeposit > 0) {
    if (availableBalance <= 0.005) {
      if (refundedAmount >= originalDeposit - 0.005) depositStatus = 'Refunded';
      else if (forfeitedAmount >= originalDeposit - 0.005) depositStatus = 'Forfeited';
      else if (adjustedAmount >= originalDeposit - 0.005) depositStatus = 'Adjusted';
      else depositStatus = 'Closed';
    } else if (refundedAmount > 0) depositStatus = 'Partially Refunded';
    else depositStatus = 'Held';
  }
  return { originalDeposit, refundedAmount, adjustedAmount, forfeitedAmount, totalProcessed, availableBalance, depositStatus };
}

function completeDepositLedger(deposits, transactions) {
  const rows = (transactions || []).map(row => ({ ...row, transactionAmount: Number(row.transactionAmount || 0) }));
  const members = new Map();
  for (const dep of deposits || []) {
    const key = String(dep.member_id || dep.memberId || '');
    const group = members.get(key) || { deposits: [], ledger: [] };
    group.deposits.push(dep); members.set(key, group);
  }
  for (const row of rows) {
    const key = String(row.memberId || '');
    if (members.has(key)) members.get(key).ledger.push(row);
  }
  for (const [memberId, group] of members) {
    const sumType = pattern => group.ledger.filter(row => pattern.test(String(row.transactionType || ''))).reduce((sum, row) => sum + Number(row.transactionAmount || 0), 0);
    const synthetic = (deposit, type, amount, date, remarks) => {
      if (amount <= 0.005) return;
      const row = { voucherNumber: deposit.deposit_id || `LEGACY-${memberId}`, transactionDate: date || deposit.received_date,
        branchId: deposit.branch_id, memberId, studentName: deposit.student_name, seatNumber: deposit.seat_number,
        transactionType: type, transactionAmount: amount, paymentMode: type.includes('Refund') ? (deposit.refund_mode || '') : '',
        referenceNumber: type.includes('Refund') ? (deposit.refund_reference || '') : '', remarks, balanceBefore: 0, balanceAfter: 0 };
      rows.push(row); group.ledger.push(row);
    };
    const baseDeposit = group.deposits[0];
    const summaryReceived = group.deposits.reduce((sum, row) => sum + Number(row.deposit_received || 0), 0);
    synthetic(baseDeposit, 'Deposit Received', Math.max(0, summaryReceived - sumType(/deposit received/i)), baseDeposit.received_date, 'Historical deposit entry');
    const refundTotal = group.deposits.reduce((sum, row) => sum + Number(row.refund_amount || 0), 0);
    if (refundTotal > sumType(/refund/i) + 0.005) {
      const row = [...group.deposits].reverse().find(item => Number(item.refund_amount || 0) > 0) || baseDeposit;
      synthetic(row, 'Deposit Refund', refundTotal - sumType(/refund/i), row.refund_date, row.remarks || 'Historical deposit refund');
    }
    const deductionTotal = group.deposits.reduce((sum, row) => sum + Number(row.deduction_amount || 0), 0);
    const deductionsInLedger = sumType(/adjust|forfeit/i);
    if (deductionTotal > deductionsInLedger + 0.005) {
      const row = [...group.deposits].reverse().find(item => Number(item.deduction_amount || 0) > 0) || baseDeposit;
      const type = String(row.deposit_status || '').toLowerCase() === 'forfeited' ? 'Forfeiture' : 'Adjustment';
      synthetic(row, type, deductionTotal - deductionsInLedger, row.refund_date || row.received_date, row.deduction_reason || 'Historical deposit adjustment');
    }
  }
  rows.sort((a, b) => dateValueKey(a.transactionDate).localeCompare(dateValueKey(b.transactionDate)) || String(a.voucherNumber || '').localeCompare(String(b.voucherNumber || '')));
  const balances = new Map();
  for (const row of rows) {
    const key = String(row.memberId || ''), before = balances.get(key) || 0;
    const type = String(row.transactionType || '').toLowerCase();
    const increase = type.includes('deposit received');
    const decrease = /refund|adjust|forfeit/.test(type);
    const after = Math.max(0, before + (increase ? Number(row.transactionAmount || 0) : decrease ? -Number(row.transactionAmount || 0) : 0));
    row.balanceBefore = before; row.balanceAfter = after; balances.set(key, after);
  }
  return rows;
}

async function getMemberDepositData(memberIdValue) {
  await ensureAdmissionTables();
  const memberId = cleanText(memberIdValue, 100);
  if (!memberId) throw new Error('Member ID is required.');
  const [members] = await pool.execute(`SELECT member_id AS memberId,branch_id AS branchId,branch_name AS branchName,student_name AS studentName,mobile_number AS mobileNumber,seat_number AS seatNumber,membership_status AS membershipStatus,monthly_fee AS monthlyFee,deposit_amount AS depositAmount,application_id AS applicationId FROM members WHERE member_id=? LIMIT 1`, [memberId]);
  const member = members[0];
  if (!member) throw new Error('Member was not found.');
  const [deposits] = await pool.execute(`SELECT * FROM deposits WHERE member_id=? ORDER BY received_date,id`, [memberId]);
  const [transactions] = await pool.execute(`SELECT transaction_type AS transactionType,transaction_amount AS transactionAmount FROM deposit_transactions WHERE member_id=?`, [memberId]);
  const summary = calculateDepositSummary(deposits, transactions);
  const latest = deposits[deposits.length - 1] || {};
  const branch = await getBranch(pool, member.branchId);
  await subEnsure();const plan=await subPlan(pool,{application_id:member.applicationId});member.declaredEnd=dateValueKey(plan.declared_end);const displayDepositStatus=depositLifecycle(summary,member.membershipStatus,member.declaredEnd,dateKeyInZone(),Number(branch?.refundableDeposit||DEFAULT_DEPOSIT));
  const [receipts] = await pool.execute(`SELECT receipt_number AS receiptNumber,payment_date AS paymentDate,payment_mode AS paymentMode,reference_number AS referenceNumber FROM payments WHERE member_id=? AND deposit>0 ORDER BY payment_date DESC,id DESC LIMIT 1`, [memberId]);
  const receipt = receipts[0] ? { ...receipts[0], paymentDate: formatDateForWeb(receipts[0].paymentDate) } : null;
  const [[wa]]=await pool.execute("SELECT deposit_due FROM wa_admissions WHERE member_id=? AND status='Completed'",[memberId]);
  const depositRemaining=wa?Math.max(0,Number(wa.deposit_due)-summary.originalDeposit):null;
  return { success: true, whatsappAdmission:Boolean(wa), depositRemaining, member: { ...member, seatNumber: Number(member.seatNumber || 0), membershipStatus: member.membershipStatus || '' },
    deposit: { ...summary, receivedDate: formatDateForWeb(latest.received_date), depositId: latest.deposit_id || '', depositStatus: displayDepositStatus },
    depositReceipt: receipt, defaultDeposit: Number(branch?.refundableDeposit || DEFAULT_DEPOSIT) };
}

async function lookupDepositCollectionBySeat(branchIdValue, seatValue) {
  const branchId = cleanText(branchIdValue, 40), seatNumber = Number(seatValue);
  if (!branchId || !Number.isInteger(seatNumber) || seatNumber < 1) throw new Error('Enter a valid seat number.');
  const [rows] = await pool.execute(`SELECT m.member_id AS memberId,m.branch_id AS branchId,m.branch_name AS branchName,m.student_name AS studentName,m.mobile_number AS mobileNumber,m.seat_number AS seatNumber,m.membership_status AS membershipStatus FROM members m WHERE m.branch_id=? AND m.seat_number=? AND m.membership_status NOT IN ('Terminated','Left') LIMIT 1`, [branchId, seatNumber]);
  if (!rows.length) return { success: false, message: 'No current member is allocated to this seat.' };
  const member = rows[0];
  const [deposits] = await pool.execute(`SELECT * FROM deposits WHERE branch_id=? AND member_id=?`, [branchId, member.memberId]);
  const [transactions] = await pool.execute(`SELECT transaction_type AS transactionType,transaction_amount AS transactionAmount FROM deposit_transactions WHERE branch_id=? AND member_id=?`, [branchId, member.memberId]);
  const summary = calculateDepositSummary(deposits, transactions);
  return { success: true, alreadyHasDeposit: summary.originalDeposit > 0, member,
    depositAmount: summary.originalDeposit, depositStatus: summary.depositStatus,
    defaultDeposit: Number((await getBranch(pool, branchId))?.refundableDeposit || DEFAULT_DEPOSIT) };
}

async function collectMemberDeposit(dataValue, wpId=null) {
  await ensureAdmissionTables();
  const data = dataValue || {}, memberId = cleanText(data.memberId, 100);
  const amount = Number(data.amount), receivedDate = parseDate(data.paymentDate);
  const mode = cleanText(data.paymentMode, 40), reference = cleanText(data.referenceNumber, 160);
  const remarks = cleanText(data.remarks, 1500);
  if (!memberId || !Number.isFinite(amount) || amount <= 0 || !receivedDate || !mode) throw new Error('Enter a valid deposit amount, received date and payment mode.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [members] = await connection.execute(`SELECT * FROM members WHERE member_id=? FOR UPDATE`, [memberId]);
    const member = members[0];
    if (!member) throw new Error('Member was not found.');
    if (['Terminated','Left'].includes(member.membership_status)) throw new Error('A deposit cannot be collected after the member has exited.');
    await wpLock(connection,wpId,member,mode,amount,reference,'deposit','');
    const [existing] = await connection.execute(`SELECT * FROM deposits WHERE branch_id=? AND member_id=? ORDER BY id FOR UPDATE`, [member.branch_id, memberId]);
    const [[wa]]=await connection.execute("SELECT deposit_due FROM wa_admissions WHERE member_id=? AND status='Completed'",[memberId]);
    const already=existing.reduce((sum,x)=>sum+Number(x.deposit_received||0),0);
    if(existing.length&&!wa)throw new Error('A deposit has already been recorded for this member. A second deposit cannot be collected.');
    if(wa&&(amount>wa.deposit_due-already+0.001||existing.some(x=>Number(x.refund_amount||0)>0||Number(x.deduction_amount||0)>0)))throw new Error('Deposit top-up exceeds the original outstanding amount, or deposit was already adjusted/refunded.');
    if(reference){const [[dup]]=await connection.execute("SELECT COUNT(*) n FROM payments WHERE UPPER(REPLACE(reference_number,' ',''))=?",[reference.replace(/\s+/g,'').toUpperCase()]);if(dup.n)throw new Error('Payment reference already exists.');}
    const depositId = existing[0]?.deposit_id || await nextId(connection, 'deposits', 'deposit_id', 'DEP', member.branch_id);
    const voucher = await nextId(connection, 'deposit_transactions', 'voucher_number', 'DVT', member.branch_id);
    const receipt = await nextId(connection, 'payments', 'receipt_number', 'RCP', member.branch_id);
    if(existing.length)await connection.execute('UPDATE deposits SET deposit_received=deposit_received+? WHERE deposit_id=?',[amount,depositId]);
    else await connection.execute(`INSERT INTO deposits (deposit_id,branch_id,branch_name,member_id,student_name,seat_number,deposit_received,received_date,deposit_status,deduction_amount,refund_amount,remarks) VALUES (?,?,?,?,?,?,?,?,'Held',0,0,?)`, [depositId, member.branch_id, member.branch_name, memberId, member.student_name, member.seat_number, amount, receivedDate, remarks || 'Refundable membership deposit received']);
    await connection.execute(`INSERT INTO deposit_transactions (voucher_number,transaction_date,branch_id,branch_name,member_id,student_name,seat_number,transaction_type,transaction_amount,payment_mode,reference_number,remarks,balance_before,balance_after,created_date,created_by) VALUES (?,?,?,?,?, ?,?,'Deposit Received',?,?,?, ?,?,?,UTC_TIMESTAMP(),'Staff')`, [voucher, `${receivedDate} 12:00:00`, member.branch_id, member.branch_name, memberId, member.student_name, member.seat_number, amount, mode, reference || null, remarks || 'Refundable membership deposit received', already, already+amount]);
    await connection.execute(`INSERT INTO payments (receipt_number,payment_date,branch_id,branch_name,member_id,student_name,seat_number,payment_type,monthly_fee,deposit,other_amount,total_amount,payment_mode,reference_number,remarks,created_date,upload_source) VALUES (?,?,?,?,?,?,?,'Deposit',0,?,0,?,?,?,?,UTC_TIMESTAMP(),'Deposit Management')`, [receipt, receivedDate, member.branch_id, member.branch_name, memberId, member.student_name, member.seat_number, amount, amount, mode, reference || null, remarks || 'Refundable membership deposit received']);
    await connection.execute(`UPDATE members SET deposit_amount=?,deposit_status='Held',deposit_received_date=?,last_updated=UTC_TIMESTAMP() WHERE member_id=?`, [already+amount, receivedDate, memberId]);
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Collected','Deposit',?,?, 'Staff')`, [createBusinessId('LOG', member.branch_id), member.branch_id, memberId, `Deposit ₹${amount.toFixed(2)} collected; receipt ${receipt}`]);
    await wpFinish(connection,wpId,member,receipt,amount,mode,Math.max(0,Number(wa?.deposit_due||amount)-already-amount));
    await connection.commit();
    if(wpId)await admissionDispatch(`WP:${wpId}:approved`).catch(e=>waLog('PAYMENT_DISPATCH_FAILED',{error:waError(e)}));
    else await sendWhatsAppSafely({ phone: member.mobile_number, name: member.student_name, eventKey: 'deposit_received',
      message: `Refundable deposit of ₹${amount.toFixed(2)} received. Deposit voucher: ${voucher}. This amount is held as a refundable deposit, subject to the deposit terms.`, reference: receipt });
    return { success: true, amount, receiptNumber: receipt, voucherNumber: voucher, studentName: member.student_name };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function processDepositTransaction(dataValue) {
  const data = dataValue || {}, memberId = cleanText(data.memberId, 100);
  const type = cleanText(data.transactionType, 40), date = parseDate(data.transactionDate);
  let amount = Number(data.transactionAmount);
  const mode = cleanText(data.paymentMode, 40);let reference = cleanText(data.referenceNumber, 160);const remarks = cleanText(data.remarks, 1500);
  if (!memberId || !['Full Refund','Partial Refund','Adjustment','Forfeiture'].includes(type) || !date || !Number.isFinite(amount) || amount <= 0 || !remarks) throw new Error('Complete the deposit transaction details.');
  const isRefund=['Full Refund','Partial Refund'].includes(type),receiver=cleanText(data.receiverName,200),upi=cleanText(data.receiverUpi,160),senderUpi=cleanText(data.senderUpi,160);let proof=null;if(isRefund){await subEnsure();if(!['UPI','Cash'].includes(mode)||!receiver||data.paidConfirmed!==true)throw new Error('Select UPI or Cash, enter receiver and confirm actual payment');if(date>dateKeyInZone())throw new Error('Refund date cannot be in the future');if(mode==='UPI'&&(!/^[^\s@]+@[^\s@]+$/.test(upi)||! /^[^\s@]+@[^\s@]+$/.test(senderUpi)||!reference))throw new Error('Sender and receiver UPI IDs and transaction reference required');if(mode==='UPI'&&data.refundProof){proof=decodeDataUrl(data.refundProof,['image/jpeg','image/png','image/webp'],2*1024*1024,'Refund proof');if(!proof||!validMedia(proof.buffer,proof.mimeType))throw new Error('Invalid refund screenshot');}}
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [members] = await connection.execute(`SELECT * FROM members WHERE member_id=? FOR UPDATE`, [memberId]);
    const member = members[0];
    if (!member) throw new Error('Member was not found.');
    if (!['Terminated','Left'].includes(member.membership_status)) throw new Error('Deposit refunds and closure transactions are allowed only after the membership is closed or the student has left.');
    const [deposits] = await connection.execute(`SELECT * FROM deposits WHERE member_id=? ORDER BY id FOR UPDATE`, [memberId]);
    if (!deposits.length) throw new Error('No deposit is recorded for this member.');
    const [ledger] = await connection.execute(`SELECT transaction_type AS transactionType,transaction_amount AS transactionAmount FROM deposit_transactions WHERE member_id=?`, [memberId]);
    const summary = calculateDepositSummary(deposits, ledger);
    if (summary.availableBalance <= 0) throw new Error('No refundable deposit balance remains.');
    if (type === 'Full Refund' && Math.abs(amount-summary.availableBalance)>0.005) throw new Error('Refund balance changed. Reload before recording payment.');
    if (amount > summary.availableBalance + 0.005) throw new Error(`Amount exceeds the available deposit balance of ₹${summary.availableBalance.toFixed(2)}.`);
    const balanceAfter = Math.max(0, summary.availableBalance - amount);
    const voucher = await nextId(connection, 'deposit_transactions', 'voucher_number', 'DVT', member.branch_id);
    if(isRefund&&mode==='UPI'){const [[dup]]=await connection.execute('SELECT COUNT(*) n FROM fee_refunds WHERE upi_reference=?',[reference.toUpperCase()]);if(dup.n)throw new Error('UPI refund reference already used');await connection.execute('INSERT INTO refund_used_references(reference_key,voucher_number) VALUES (?,?)',[reference.toUpperCase(),voucher]);}if(isRefund&&mode==='Cash')reference=voucher;
    await connection.execute(`INSERT INTO deposit_transactions (voucher_number,transaction_date,branch_id,branch_name,member_id,student_name,seat_number,transaction_type,transaction_amount,payment_mode,reference_number,remarks,balance_before,balance_after,created_date,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(),'Staff')`, [voucher, `${date} 12:00:00`, member.branch_id, member.branch_name, memberId, member.student_name, member.seat_number, type, amount, mode || 'Not Applicable', reference || null, remarks, summary.availableBalance, balanceAfter]);
    if(isRefund){const details={voucher,memberId,seat:member.seat_number,originalDeposit:summary.originalDeposit,previouslyRefunded:summary.refundedAmount,deductions:summary.adjustedAmount+summary.forfeitedAmount,student:member.student_name,branch:member.branch_name,date,mode,receiver,upi:mode==='UPI'?upi:'',senderUpi:mode==='UPI'?senderUpi:'',reference:mode==='UPI'?reference:voucher,amount,balanceBefore:summary.availableBalance,balanceAfter,remarks};await connection.execute('INSERT INTO deposit_refund_vouchers(voucher_number,member_id,upi_reference,details) VALUES (?,?,?,?)',[voucher,memberId,mode==='UPI'?reference.toUpperCase():null,JSON.stringify(details)]);if(proof)await connection.execute('INSERT INTO deposit_refund_proofs(voucher_number,mime,encrypted_file) VALUES (?,?,?)',[voucher,proof.mimeType,admissionFileEncrypt(proof.buffer)]);}
    const depositRow = deposits[deposits.length - 1];
    const refundsAfter = summary.refundedAmount + (type.includes('Refund') ? amount : 0);
    const deductionsAfter = summary.adjustedAmount + (type === 'Adjustment' ? amount : 0);
    const forfeitedAfter = summary.forfeitedAmount + (type === 'Forfeiture' ? amount : 0);
    const nextStatus = balanceAfter <= 0.005
      ? (refundsAfter >= summary.originalDeposit - 0.005 ? 'Refunded' : forfeitedAfter >= summary.originalDeposit - 0.005 ? 'Forfeited' : deductionsAfter >= summary.originalDeposit - 0.005 ? 'Adjusted' : 'Closed')
      : (refundsAfter > 0 ? 'Partially Refunded' : 'Initiate Refund');
    await connection.execute(`UPDATE deposits SET refund_amount=?,deduction_amount=?,refund_date=IF(?='refund',?,refund_date),refund_mode=IF(?='refund',?,refund_mode),refund_reference=IF(?='refund',?,refund_reference),deduction_reason=IF(?='deduct',?,deduction_reason),deposit_status=?,remarks=CONCAT(COALESCE(remarks,''),?) WHERE id=?`, [refundsAfter, deductionsAfter + forfeitedAfter, type.includes('Refund') ? 'refund' : '', date, type.includes('Refund') ? 'refund' : '', mode, type.includes('Refund') ? 'refund' : '', reference, ['Adjustment','Forfeiture'].includes(type) ? 'deduct' : '', remarks, nextStatus, `\n${type}: ${remarks}`, depositRow.id]);
    if(deposits.length>1)await connection.execute('UPDATE deposits SET refund_amount=0,deduction_amount=0,deposit_status=? WHERE member_id=? AND id<>?',[nextStatus,memberId,depositRow.id]);
    await connection.execute(`UPDATE members SET deposit_status=?,last_updated=UTC_TIMESTAMP() WHERE member_id=?`, [nextStatus, memberId]);
    await connection.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Processed','Deposit',?,?, 'Staff')`, [createBusinessId('LOG', member.branch_id), member.branch_id, voucher, `${type} ₹${amount.toFixed(2)} for ${memberId}; available balance ₹${balanceAfter.toFixed(2)}`]);
    await connection.commit();
    await refundNotify({ phone: member.mobile_number, name: member.student_name, eventKey: 'deposit_closed',
      message: `${type} of ₹${amount.toFixed(2)} recorded against your refundable deposit. Remaining refundable balance: ₹${balanceAfter.toFixed(2)}.${isRefund?' Voucher: '+refundVoucherUrl(voucher):''}`, reference: voucher });
    return { success: true, voucherUrl:isRefund?refundVoucherUrl(voucher):null, voucherNumber: voucher, transactionType: type, transactionAmount: amount, balanceAfter, depositStatus: depositLifecycle({...summary,availableBalance:balanceAfter,refundedAmount:refundsAfter,depositStatus:nextStatus},member.membership_status,'',dateKeyInZone()) };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function getMemberDepositHistory(memberIdValue) {
  const memberId = cleanText(memberIdValue, 100);
  if (!memberId) throw new Error('Member ID is required.');
  const [members] = await pool.execute(`SELECT branch_id AS branchId,application_id,membership_status FROM members WHERE member_id=? LIMIT 1`, [memberId]);
  if (!members.length) throw new Error('Member was not found.');
  const [deposits] = await pool.execute(`SELECT * FROM deposits WHERE member_id=? ORDER BY received_date,id`, [memberId]);
  const [rows] = await pool.execute(`SELECT voucher_number AS voucherNumber,transaction_date AS transactionDate,branch_id AS branchId,member_id AS memberId,student_name AS studentName,seat_number AS seatNumber,transaction_type AS transactionType,transaction_amount AS transactionAmount,payment_mode AS paymentMode,reference_number AS referenceNumber,remarks,balance_before AS balanceBefore,balance_after AS balanceAfter FROM deposit_transactions WHERE member_id=? ORDER BY transaction_date,id`, [memberId]);
  const completed = completeDepositLedger(deposits, rows);
  const summary = calculateDepositSummary(deposits, completed);await subEnsure();const plan=await subPlan(pool,members[0]);const branch=await getBranch(pool,members[0].branchId);summary.depositStatus=depositLifecycle(summary,members[0].membership_status,dateValueKey(plan.declared_end),dateKeyInZone(),Number(branch?.refundableDeposit||DEFAULT_DEPOSIT));
  const transactions = completed.filter(row => row.memberId === memberId).map(row => ({ ...row,
    transactionDate: row.transactionDate instanceof Date ? formatDateTimeForWeb(row.transactionDate) : formatDateForWeb(row.transactionDate),
    transactionAmount: Number(row.transactionAmount || 0), balanceBefore: Number(row.balanceBefore || 0), balanceAfter: Number(row.balanceAfter || 0) }));
  return { success: true, summary, transactions };
}

async function getDepositManagementData(branchIdValue, filtersValue) {
  const branchId = cleanText(branchIdValue, 40), filters = filtersValue || {};
  if (!branchId) return { success: false, message: 'Please select a branch.' };
  const fromDate = parseDate(filters.fromDate), toDate = parseDate(filters.toDate);
  if (fromDate && toDate && fromDate > toDate) throw new Error('From date cannot be after To date.');
  const [members] = await pool.execute(`SELECT member_id AS memberId,branch_id AS branchId,branch_name AS branchName,student_name AS studentName,mobile_number AS mobileNumber,seat_number AS seatNumber,membership_status AS membershipStatus,application_id AS applicationId FROM members WHERE branch_id=? ORDER BY seat_number`, [branchId]);
  const [deposits] = await pool.execute(`SELECT * FROM deposits WHERE branch_id=? ORDER BY received_date,id`, [branchId]);
  const [ledgerRows] = await pool.execute(`SELECT voucher_number AS voucherNumber,transaction_date AS transactionDate,branch_id AS branchId,member_id AS memberId,student_name AS studentName,seat_number AS seatNumber,transaction_type AS transactionType,transaction_amount AS transactionAmount,payment_mode AS paymentMode,reference_number AS referenceNumber,remarks,balance_before AS balanceBefore,balance_after AS balanceAfter FROM deposit_transactions WHERE branch_id=? ORDER BY transaction_date,id`, [branchId]);
  const ledger = completeDepositLedger(deposits, ledgerRows);
  await subEnsure();const [plans]=await pool.execute('SELECT application_id,declared_end FROM subscription_plans');const endMap=new Map(plans.map(p=>[p.application_id,dateValueKey(p.declared_end)]));const branch=await getBranch(pool,branchId);
  const memberRows = members.map(member => {
    const dep = deposits.filter(row => row.member_id === member.memberId);
    const tx = ledger.filter(row => row.memberId === member.memberId);
    const summary = calculateDepositSummary(dep, tx);
    const receivedDate = dep.length ? dep.map(row => dateValueKey(row.received_date)).filter(Boolean).sort()[0] : '';
    const declaredEnd=endMap.get(member.applicationId)||'';
    return { ...member, ...summary, declaredEnd, depositStatus: depositLifecycle(summary,member.membershipStatus,declaredEnd,dateKeyInZone(),Number(branch?.refundableDeposit||DEFAULT_DEPOSIT)),
      seatNumber: Number(member.seatNumber || (dep[0] && dep[0].seat_number) || 0), receivedDate: formatDateForWeb(receivedDate) };
  });
  const search = cleanText(filters.searchText, 200).toLowerCase();
  const status = cleanText(filters.status || 'All', 40);
  const filteredMembers = memberRows.filter(member => {
    if (status==='Pending Collection' ? (!['Not Received','Partially Collected'].includes(member.depositStatus)||['Left','Terminated'].includes(member.membershipStatus)) : status !== 'All' && member.depositStatus !== status) return false;
    if (search && ![member.memberId, member.studentName, member.mobileNumber, member.seatNumber].join(' ').toLowerCase().includes(search)) return false;
    if (fromDate && member.receivedDate && dateValueKey(member.receivedDate) < fromDate) return false;
    if (toDate && member.receivedDate && dateValueKey(member.receivedDate) > toDate) return false;
    return true;
  });
  const transactions = ledger.filter(row => {
    const date = dateValueKey(row.transactionDate);
    if (fromDate && date < fromDate) return false;
    if (toDate && date > toDate) return false;
    if (search && ![row.memberId, row.studentName, row.seatNumber, row.voucherNumber].join(' ').toLowerCase().includes(search)) return false;
    return true;
  }).map(row => ({ ...row, transactionDate: formatDateForWeb(row.transactionDate), transactionAmount: Number(row.transactionAmount || 0), amount: Number(row.transactionAmount || 0), balanceBefore: Number(row.balanceBefore || 0), balanceAfter: Number(row.balanceAfter || 0) }));
  return { success: true, members: filteredMembers, transactions,
    summary: { collected: memberRows.reduce((sum, row) => sum + row.originalDeposit, 0), held: memberRows.filter(r=>['Held','Partially Collected'].includes(r.depositStatus)).reduce((sum,r)=>sum+r.availableBalance,0), liability:memberRows.reduce((sum,r)=>sum+r.availableBalance,0), initiate:memberRows.filter(r=>r.depositStatus==='Initiate Refund').reduce((sum,r)=>sum+r.availableBalance,0), partial:memberRows.filter(r=>r.depositStatus==='Partially Refunded').reduce((sum,r)=>sum+r.availableBalance,0), refunded: memberRows.reduce((sum, row) => sum + row.refundedAmount, 0), pendingCount: memberRows.filter(row => ['Not Received','Partially Collected'].includes(row.depositStatus) && !['Terminated','Left'].includes(row.membershipStatus)).length } };
}

async function getReceiptDetails(receiptValue) {
  const receiptNumber = cleanText(receiptValue, 160);
  if (!receiptNumber) throw new Error('Receipt number is required.');
  const [rows] = await pool.execute(`SELECT p.receipt_number AS receiptNumber,p.payment_date AS paymentDate,p.branch_id AS branchId,p.branch_name AS branchName,p.member_id AS memberId,p.student_name AS studentName,p.seat_number AS seatNumber,p.payment_type AS paymentType,p.period_from AS periodFrom,p.period_to AS periodTo,p.monthly_fee AS membershipFee,p.deposit AS depositAmount,p.other_amount AS otherAmount,p.total_amount AS totalAmount,p.payment_mode AS paymentMode,p.reference_number AS referenceNumber,p.remarks,p.created_date AS createdDate,b.address AS branchAddress FROM payments p LEFT JOIN branches b ON b.branch_id=p.branch_id WHERE p.receipt_number=? LIMIT 1`, [receiptNumber]);
  if (!rows.length) throw new Error('Receipt was not found.');
  const row = rows[0], total = Number(row.totalAmount || 0);
  return { success: true, receipt: { ...row, paymentDate: formatDateForWeb(row.paymentDate), periodFrom: formatDateForWeb(row.periodFrom), periodTo: formatDateForWeb(row.periodTo), membershipFee: Number(row.membershipFee || 0), depositAmount: Number(row.depositAmount || 0), otherAmount: Number(row.otherAmount || 0), totalAmount: total, paymentMode: row.paymentMode || '', referenceNumber: row.referenceNumber || '', branchAddress: row.branchAddress || '', branchPhone: '', amountInWords: amountInWords(total), createdDate: formatDateTimeForWeb(row.createdDate) } };
}

function amountInWords(value) {
  const small = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const underThousand = number => {
    let n = Math.floor(number), words = [];
    if (n >= 100) { words.push(small[Math.floor(n / 100)], 'Hundred'); n %= 100; }
    if (n >= 20) { words.push(tens[Math.floor(n / 10)]); n %= 10; }
    if (n > 0) words.push(small[n]);
    return words.join(' ');
  };
  const integer = Math.floor(Math.max(0, Number(value) || 0));
  const paise = Math.round((Math.max(0, Number(value) || 0) - integer) * 100);
  let remaining = integer, parts = [];
  for (const [unit, size] of [['Crore', 10000000], ['Lakh', 100000], ['Thousand', 1000], ['', 1]]) {
    const count = Math.floor(remaining / size);
    if (count) { parts.push(`${underThousand(count)}${unit ? ` ${unit}` : ''}`); remaining %= size; }
  }
  return `Rupees ${parts.join(' ') || 'Zero'}${paise ? ` and ${underThousand(paise)} Paise` : ''} only`;
}

async function nextId(connection, table, idColumn, prefix, branchId) {
  // Random suffix keeps public submissions safe under concurrent requests.
  // IDs remain human-readable and use the app's original prefixes.
  return createBusinessId(prefix, branchId);
}

async function formDataForPaymentUpload() {
  const now = new Date();
  const current = new Date(`${dateKeyInZone(now)}T12:00:00+05:30`);
  const months = [];
  for (let offset = -12; offset <= 3; offset += 1) {
    const month = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + offset, 1, 12));
    const value = `${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
    months.push({ value, label: new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: TZ }).format(month), current: offset === 0 });
  }
  return {
    success: true,
    organisationName: ORG_NAME,
    paymentDate: displayDate(now),
    branches: await getActiveBranches(),
    months: months.reverse()
  };
}

async function submitRegistration(formData, baseUrl) {
 await subEnsure();
  const data = formData || {};
  const branchId = cleanText(data.branchId, 40);
  const studentName = cleanText(data.studentName, 100);
  const fatherName = cleanText(data.fatherName || data.guardianName, 100);
  const gender = cleanText(data.gender, 20);
  const mobile = cleanPhone(data.mobileNumber);
  const emergency = cleanPhone(data.emergencyContact);
  const email = cleanText(data.emailId || data.mailId, 254).toLowerCase();
  const aadhaar = String(data.waToken || data.approvedSeat != null ? '' : data.aadhaarNumber || '').replace(/\D/g, '');
  const address = cleanText(data.address, 1000);
  const course = cleanText(data.courseExam, 150);
  const preferredDate = parseDate(data.preferredJoiningDate);
  const qualification = cleanText(data.qualification, 250);
  const referral = cleanText(data.referralSource, 200);

  if (!branchId) throw new Error('Please select a branch.');
  if (!studentName) throw new Error('Student name is required.');
  if (!fatherName) throw new Error('Father’s name is required.');
  if (!['Male', 'Female', 'Transgender'].includes(gender)) throw new Error('Select a valid gender.');
  if (!isIndianMobile(mobile)) throw new Error('Enter a valid 10-digit mobile number.');
  if (emergency && !isIndianMobile(emergency)) throw new Error('Enter a valid emergency contact number.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.');
  if (aadhaar && !/^\d{12}$/.test(aadhaar)) throw new Error('Enter a valid 12-digit Aadhaar number.');

  const connection = await pool.getConnection();
  let photo = { fileId: '', fileUrl: '' };
  try {
    await connection.beginTransaction();
    let wa = data.waToken ? await admissionFormContext(data.waToken,connection,true) : null;
    if (!wa && data.approvedSeat != null) {
      // URL values are hints, not credentials. Never expose payment details through this flow.
      await ensureAdmissionTables();
      const seat=Number(data.approvedSeat);
      if(!Number.isSafeInteger(seat)||seat<1||!preferredDate)throw new Error('Check your registration details with the branch.');
      const [matches]=await connection.execute("SELECT * FROM wa_admissions WHERE branch_id=? AND phone=? AND held_seat=? AND joining_date=? AND status='Form Sent' AND (application_id IS NULL OR application_id='') FOR UPDATE",[branchId,whatsappPhoneE164(mobile),seat,preferredDate]);
      if(matches.length!==1)throw new Error('Unable to match the registration. Check your WhatsApp mobile and contact the branch.');
      const r=matches[0];
      const [[held]]=await connection.execute('SELECT status,remarks FROM seats WHERE branch_id=? AND seat_number=? FOR UPDATE',[branchId,seat]);
      if(!held||held.status!=='Reserved'||held.remarks!==`WA HOLD ${r.request_id}`)throw new Error('Contact the branch to confirm your seat.');
      const [[p]]=await connection.execute("SELECT COALESCE(SUM(fee_paid),0) feePaid,COALESCE(SUM(deposit_paid),0) depositPaid FROM wa_admission_receipts WHERE request_id=? AND status='Verified'",[r.request_id]);
      wa={r,p};
    }
    if(wa && (wa.r.branch_id!==branchId || wa.r.phone!==whatsappPhoneE164(mobile) || dateValueKey(wa.r.joining_date)!==preferredDate))throw new Error('Registration must use the approved branch, WhatsApp mobile and joining date.');
    const branch = await getBranch(connection, branchId);
    if (!branch || branch.status !== 'Active') throw new Error('The selected branch is not available.');
    const [duplicates] = await connection.execute(
      `SELECT application_id FROM registrations
        WHERE branch_id = ? AND mobile_number = ? AND status IN ('Pending','Under Review','Payment Pending') LIMIT 1`,
      [branchId, mobile]
    );
    if (duplicates.length) throw new Error('A pending application already exists for this mobile number at this branch.');

    photo = await savePrivateUpload(wa ? null : data.studentPhoto, {
      allowedTypes: ['image/jpeg', 'image/png', 'image/webp'],
      maxBytes: 5 * 1024 * 1024,
      label: 'Student photo',
      prefix: 'student-photo',
      baseUrl
    });
    const applicationId = await nextId(connection, 'registrations', 'application_id', 'APP', branchId);
    await connection.execute(
      `INSERT INTO registrations
       (application_id, submitted_date, branch_id, branch_name, student_name,
        mobile_number, guardian_name, address, course_exam, preferred_joining_date,
        emergency_contact, status, monthly_fee, deposit_amount, payment_status,
        father_name, gender, mail_id, aadhaar_number, qualification, referral_source,
        photo_url, photo_file_id)
       VALUES (?, NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, 'Not Paid', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [applicationId, branchId, branch.branchName, studentName, mobile, fatherName,
       address, course, preferredDate, emergency || null,
       Number(wa ? wa.r.monthly_fee : (branch.monthlyFee || DEFAULT_MONTHLY_FEE)),
       Number(wa ? wa.r.deposit_due : (branch.refundableDeposit || DEFAULT_DEPOSIT)), fatherName, gender,
       email || null, aadhaar || null, qualification, referral,
       photo.fileUrl || null, photo.fileId || null]
    );
    await subCapture(connection,applicationId,data.declaredEndDate,preferredDate);
    if(wa){
      const paymentStatus=wa.p.feePaid>=wa.r.fee_due&&wa.p.depositPaid>=wa.r.deposit_due?'Paid':wa.p.feePaid+wa.p.depositPaid>0?'Partial':'Not Paid';
      await connection.execute('UPDATE registrations SET payment_status=?,admin_remarks=? WHERE application_id=?',[paymentStatus,`WhatsApp request ${wa.r.request_id}; preferences ${wa.r.preferences||'Any'}; reserved seat ${wa.r.held_seat}`,applicationId]);
      await connection.execute("UPDATE wa_admissions SET status='Application Submitted',application_id=?,form_token=NULL WHERE request_id=?",[applicationId,wa.r.request_id]);
    }
    if(wa)await admissionQueue(connection,`${applicationId}:submitted`,{...wa.r,display_name:studentName},'registration_received',`Registration received. Application ${applicationId}; branch ${branch.branchName}; reserved seat ${wa.r.held_seat}. Awaiting final admin approval.`,applicationId);
    await connection.commit();
    if (!wa && data.whatsappOptIn) await saveWhatsAppConsentSafely(mobile, studentName, branchId, 'Public registration form');
    const whatsapp = wa ? (await admissionDispatch(`${applicationId}:submitted`).catch(e=>({success:false,status:'Pending dispatch'}))||{status:'Queued'}) : await sendWhatsAppSafely({ phone: mobile, name: studentName, eventKey: 'registration_received',
      message: `We received your registration ${applicationId} for ${branch.branchName}. Our team will review it and contact you about seat allocation and payment.`, reference: applicationId });
    return { success: true, applicationId, studentName, branchName: branch.branchName, whatsappStatus: whatsapp.status, message: 'Registration submitted successfully.' };
  } catch (error) {
    await connection.rollback();
    if (photo.fileId) await fs.unlink(path.join(UPLOAD_DIR, photo.fileId)).catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

async function submitDailyWalkIn(formData, baseUrl) {
  await ensureAdmissionTables();
  const data = formData || {};
  const branchId = cleanText(data.branchId, 40);
  const studentName = cleanText(data.studentName, 100);
  const mobile = cleanPhone(data.mobileNumber);
  const aadhaar = String(data.aadhaarNumber || '').replace(/\D/g, '');
  if (!branchId) throw new Error('Please select a branch.');
  if (!studentName) throw new Error('Student name is required.');
  if (!isIndianMobile(mobile)) throw new Error('Enter a valid 10-digit mobile number.');
  if (!/^\d{12}$/.test(aadhaar)) throw new Error('Enter a valid 12-digit Aadhaar number.');

  const connection = await pool.getConnection();
  let document = { fileId: '', fileUrl: '' };
  try {
    await connection.beginTransaction();
    const paid=data.dailyReference?await dwContext(data.dailyReference,connection,true):null;
    if(paid&&(paid.branch_id!==branchId||paid.phone.slice(-10)!==mobile))throw new Error("Use the verified WhatsApp mobile and branch");
    if(!paid){const [[pendingPaid]]=await connection.execute("SELECT request_id FROM wa_daily_payments WHERE phone=? AND branch_id=? AND visit_date=? AND status IN ('Awaiting UPI','UPI Review','Cash Review','Approved','Submitted','Completed','Rejected after payment')",[whatsappPhoneE164(mobile),branchId,dateKeyInZone()]);if(pendingPaid)throw new Error("Use your verified daily registration link");}
    const branch = await getBranch(connection, branchId);
    if (!branch || branch.status !== 'Active') throw new Error('The selected branch is not available.');
    const [duplicates] = await connection.execute(
      `SELECT daily_application_id FROM daily_walk_ins
        WHERE branch_id = ? AND mobile_number = ? AND status = 'Pending' LIMIT 1`,
      [branchId, mobile]
    );
    if (duplicates.length) throw new Error('A pending daily walk-in application already exists for this mobile number.');
    document = await savePrivateUpload(data.aadhaarDocument, {
      allowedTypes: ['application/pdf', 'image/jpeg', 'image/png'],
      maxBytes: 5 * 1024 * 1024,
      label: 'Aadhaar document',
      prefix: 'daily-aadhaar',
      baseUrl
    });
    const applicationId = await nextId(connection, 'daily_walk_ins', 'daily_application_id', 'DAY', branchId);
    await connection.execute(
      `INSERT INTO daily_walk_ins
       (daily_application_id, submitted_date, visit_date, branch_id, branch_name,
        student_name, mobile_number, aadhaar_number, aadhaar_document_url,
        aadhaar_document_file_id, daily_fee, status)
       VALUES (?, NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')`,
      [applicationId, paid?dateValueKey(paid.visit_date):dateKeyInZone(), branchId, branch.branchName, studentName,
       mobile, aadhaar, document.fileUrl || null, document.fileId || null, paid?75:DAILY_FEE]
    );
    if(paid)await connection.execute("UPDATE wa_daily_payments SET status='Submitted',application_id=? WHERE request_id=?",[applicationId,paid.request_id]);
    await connection.commit();
    if (data.whatsappOptIn) await saveWhatsAppConsentSafely(mobile, studentName, branchId, 'Public daily walk-in form');
    const whatsapp = await refundNotify({ phone: mobile, name: studentName, eventKey: 'daily_walkin_received',
      message: `Your daily walk-in application ${applicationId} for ${branch.branchName} has been received. The centre will confirm the visit details.`, reference: applicationId });
    return { success: true, applicationId, studentName, branchName: branch.branchName, whatsappStatus: whatsapp.status, message: 'Daily walk-in application submitted successfully.' };
  } catch (error) {
    await connection.rollback();
    if (document.fileId) await fs.unlink(path.join(UPLOAD_DIR, document.fileId)).catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

async function lookupMemberBySeat(branchIdValue, seatValue) {
  const branchId = cleanText(branchIdValue, 40);
  const seatNumber = Number(seatValue);
  if (!branchId) throw new Error('Select a branch.');
  if (!Number.isInteger(seatNumber) || seatNumber < 1) throw new Error('Enter a valid seat number.');
  const [rows] = await pool.execute(
    `SELECT member_id AS memberId, branch_id AS branchId, branch_name AS branchName,
            student_name AS studentName, seat_number AS seatNumber,
            monthly_fee AS monthlyFee, membership_status AS membershipStatus
       FROM members WHERE branch_id = ? AND seat_number = ?
        AND membership_status NOT IN ('Terminated','Left') LIMIT 1`, [branchId, seatNumber]
  );
  if (!rows.length) throw new Error('No active member was found for this branch and seat number.');
  const member = rows[0];
  member.monthlyFee = Number(member.monthlyFee || DEFAULT_MONTHLY_FEE);
  return { success: true, member };
}

async function submitPublicPaymentReceipt(formData, baseUrl) {
  const data = formData || {};
  const branchId = cleanText(data.branchId, 40);
  const seatNumber = Number(data.seatNumber);
  const feeMonth = cleanText(data.feeMonth, 7);
  const mobile=cleanPhone(data.mobileNumber);
  if(!isIndianMobile(mobile))throw new Error('Enter your registered 10-digit mobile number.');
  if (!branchId) throw new Error('Select a branch.');
  if (!Number.isInteger(seatNumber) || seatNumber < 1) throw new Error('Enter a valid seat number.');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(feeMonth)) throw new Error('Select the bill month.');
  const [[match]]=await pool.execute("SELECT member_id FROM members WHERE branch_id=? AND seat_number=? AND mobile_number=? AND membership_status NOT IN ('Terminated','Left') LIMIT 1",[branchId,seatNumber,mobile]);
  if(!match)throw new Error('Unable to verify the receipt details. Check your registered mobile, branch and seat.');
  const image = await savePrivateUpload(data.receiptImage, {
    allowedTypes: ['image/jpeg', 'image/png', 'image/webp'],
    maxBytes: 5 * 1024 * 1024,
    label: 'Receipt image',
    prefix: 'payment-receipt',
    baseUrl
  });
  if (!image.fileId) throw new Error('Select a receipt image to upload.');

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [members] = await connection.execute(
      `SELECT m.member_id AS memberId, m.branch_id AS branchId,
              m.branch_name AS branchName, m.student_name AS studentName, m.mobile_number AS mobileNumber,
              m.seat_number AS seatNumber
         FROM members m WHERE m.branch_id = ? AND m.seat_number = ?
          AND m.mobile_number=? AND m.member_id=? AND m.membership_status NOT IN ('Terminated','Left') LIMIT 1 FOR UPDATE`, [branchId, seatNumber, mobile,match.member_id]
    );
    if (!members.length) throw new Error('Unable to verify the receipt details. Check your registered mobile, branch and seat.');
    const member = members[0];
    const [pending] = await connection.execute(
      `SELECT receipt_upload_id FROM payment_receipts
        WHERE member_id = ? AND fee_month = ? AND status = 'Pending' LIMIT 1`,
      [member.memberId, feeMonth]
    );
    if (pending.length) throw new Error('A receipt for this member and month is already awaiting verification.');
    const receiptId = await nextId(connection, 'payment_receipts', 'receipt_upload_id', 'PRU', branchId);
    await connection.execute(
      `INSERT INTO payment_receipts
       (receipt_upload_id, submitted_date, payment_date, branch_id, branch_name,
        seat_number, member_id, student_name, fee_month, receipt_image_url,
        receipt_image_file_id, status)
       VALUES (?, NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')`,
      [receiptId, dateKeyInZone(), member.branchId, member.branchName,
       member.seatNumber, member.memberId, member.studentName, feeMonth,
       image.fileUrl, image.fileId]
    );
    await connection.commit();
    // Mobile matching is not proof of control; do not change existing WhatsApp consent from this public form.
    const whatsapp = await sendWhatsAppSafely({ phone: member.mobileNumber, name: member.studentName, eventKey: 'payment_upload_received',
      message: `Your payment receipt for ${monthLabel(feeMonth)} was received and is awaiting verification. This upload is not yet a confirmed payment.`, reference: receiptId });
    return { success: true, receiptNumber: receiptId,
      branchName: member.branchName, feeMonth,
      whatsappStatus: whatsapp.status, message: 'Receipt sent successfully and is awaiting admin verification.' };
  } catch (error) {
    await connection.rollback();
    await fs.unlink(path.join(UPLOAD_DIR, image.fileId)).catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

async function getStudentApplicationDetails(memberIdValue) {
  const memberId = cleanText(memberIdValue, 80);
  if (!memberId) throw new Error('Member ID is required.');
  const [rows] = await pool.execute(
    `SELECT m.member_id, m.application_id, m.branch_id, m.branch_name,
            m.student_name, m.father_name, m.guardian_name, m.address,
            m.gender, m.mobile_number, m.emergency_contact, m.mail_id,
            m.aadhaar_number, m.qualification, m.course_exam, m.referral_source,
            m.seat_number, m.joining_date, m.photo_file_id, m.created_date,
            r.submitted_date, r.approved_date, b.address AS branch_address
       FROM members m
       LEFT JOIN registrations r ON r.application_id = m.application_id
       LEFT JOIN branches b ON b.branch_id = m.branch_id
      WHERE m.member_id = ? LIMIT 1`, [memberId]
  );
  if (!rows.length) throw new Error('Member record was not found.');
  const row = rows[0];
  const asText = value => value == null ? '' : String(value);
  const dates = value => value ? displayDate(new Date(value)) : '';
  let photoDataUrl = '';
  if (row.photo_file_id) {
    const filePath = path.join(UPLOAD_DIR, path.basename(row.photo_file_id));
    try {
      const bytes = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      photoDataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
    } catch (_) { /* Older Google Drive photo IDs are not local uploads. */ }
  }
  if(!photoDataUrl){await ensureAdmissionTables();const [[doc]]=await pool.execute("SELECT mime,encrypted_file FROM wa_student_documents WHERE member_id=? AND kind='photo' AND status='Verified'",[memberId]);if(doc?.encrypted_file)photoDataUrl=`data:${doc.mime};base64,${admissionFileDecrypt(doc.encrypted_file).toString('base64')}`;}
  return { success: true, application: {
    memberId, applicationId: asText(row.application_id), studentNumber: memberId,
    applicationDate: dates(row.approved_date || row.submitted_date || row.created_date),
    branchId: asText(row.branch_id), branchName: asText(row.branch_name),
    branchAddress: asText(row.branch_address), studentName: asText(row.student_name),
    fatherName: asText(row.father_name || row.guardian_name), address: asText(row.address),
    gender: asText(row.gender), mobileNumber: asText(row.mobile_number),
    emergencyContact: asText(row.emergency_contact), emailId: asText(row.mail_id),
    aadhaarNumber: asText(row.aadhaar_number), qualification: asText(row.qualification),
    courseExam: asText(row.course_exam), referralSource: asText(row.referral_source),
    seatNumber: row.seat_number == null ? '' : row.seat_number,
    joiningDate: dates(row.joining_date), photoDataUrl
  } };
}

async function getDailyWalkInReport(branchIdValue, monthValue) {
  const branchId = cleanText(branchIdValue, 40);
  if (!branchId) throw new Error('Please select a branch.');
  const today = dateKeyInZone();
  const selectedMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthValue || ''))
    ? String(monthValue) : today.slice(0, 7);
  const [rows] = await pool.execute(
    `SELECT daily_application_id, visit_date, student_name, mobile_number,
            seat_number, daily_fee FROM daily_walk_ins
      WHERE branch_id = ? AND status = 'Approved'
        AND visit_date >= ? AND visit_date < DATE_ADD(?, INTERVAL 1 MONTH)
      ORDER BY visit_date DESC, seat_number ASC`,
    [branchId, `${selectedMonth}-01`, `${selectedMonth}-01`]
  );
  const entries = rows.map(row => {
    const date = row.visit_date ? new Date(row.visit_date) : null;
    const dateKey = date ? date.toISOString().slice(0, 10) : '';
    return { applicationId: row.daily_application_id, dateKey,
      visitDate: date ? displayDate(date) : '', studentName: row.student_name || '',
      mobileNumber: row.mobile_number || '', seatNumber: row.seat_number || '',
      dailyFee: Number(row.daily_fee || DAILY_FEE) };
  });
  const todayUsers = entries.filter(row => row.dateKey === today);
  const byDate = new Map();
  for (const entry of entries) {
    const current = byDate.get(entry.dateKey) || { dateKey: entry.dateKey, visitDate: entry.visitDate, count: 0, income: 0 };
    current.count += 1; current.income += entry.dailyFee; byDate.set(entry.dateKey, current);
  }
  return { success: true, selectedMonth, todayDate: today,
    today: { count: todayUsers.length, income: todayUsers.reduce((s, x) => s + x.dailyFee, 0), users: todayUsers },
    month: { count: entries.length, income: entries.reduce((s, x) => s + x.dailyFee, 0),
      dailySummary: [...byDate.values()].sort((a, b) => b.dateKey.localeCompare(a.dateKey)), entries } };
}

async function ensureWhatsAppTables() {
  if (!whatsappSchemaPromise) {
    whatsappSchemaPromise = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_contacts (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        phone_e164 VARCHAR(24) NOT NULL,
        display_name VARCHAR(200) NULL,
        branch_id VARCHAR(160) NULL,
        member_id VARCHAR(160) NULL,
        consent_status VARCHAR(24) NOT NULL DEFAULT 'Not Opted In',
        consent_source VARCHAR(80) NULL,
        consent_at DATETIME NULL,
        opted_out_at DATETIME NULL,
        last_inbound_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id), UNIQUE KEY uq_whatsapp_contacts_phone (phone_e164),
        KEY idx_whatsapp_contacts_member (member_id), KEY idx_whatsapp_contacts_consent (consent_status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_message_logs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        provider_message_id VARCHAR(255) NULL,
        direction VARCHAR(16) NOT NULL,
        phone_e164 VARCHAR(24) NOT NULL,
        display_name VARCHAR(200) NULL,
        event_key VARCHAR(80) NULL,
        message_text TEXT NULL,
        message_status VARCHAR(40) NOT NULL,
        provider_response MEDIUMTEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id), UNIQUE KEY uq_whatsapp_provider_message (provider_message_id),
        KEY idx_whatsapp_logs_phone_date (phone_e164, created_at), KEY idx_whatsapp_logs_status (message_status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_sessions (
        phone_e164 VARCHAR(24) NOT NULL,
        display_name VARCHAR(200) NULL,
        branch_id VARCHAR(160) NULL,
        conversation_state VARCHAR(40) NOT NULL DEFAULT 'Idle',
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        expires_at DATETIME NULL,
        PRIMARY KEY (phone_e164), KEY idx_whatsapp_sessions_expiry (expires_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_inquiries (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        inquiry_id VARCHAR(100) NOT NULL,
        phone_e164 VARCHAR(24) NOT NULL,
        display_name VARCHAR(200) NULL,
        branch_id VARCHAR(160) NULL,
        inquiry_text TEXT NOT NULL,
        course VARCHAR(24) NULL,
        inquiry_status VARCHAR(30) NOT NULL DEFAULT 'New',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id), UNIQUE KEY uq_whatsapp_inquiry_id (inquiry_id),
        KEY idx_whatsapp_inquiry_branch_status (branch_id, inquiry_status),
        KEY idx_whatsapp_inquiry_phone (phone_e164, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      const [courseColumns] = await pool.query("SHOW COLUMNS FROM whatsapp_inquiries LIKE 'course'");
      if (!courseColumns.length) {
        try { await pool.query('ALTER TABLE whatsapp_inquiries ADD COLUMN course VARCHAR(24) NULL AFTER inquiry_text'); }
        catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error; }
      }
      await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_visitor_profiles (
        phone_e164 VARCHAR(24) NOT NULL PRIMARY KEY,
        course VARCHAR(24) NULL,
        manual_chat TINYINT(1) NOT NULL DEFAULT 0,
        chat_started_at DATETIME NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_wa_manual_chat (manual_chat,chat_started_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    })().catch(error => { whatsappSchemaPromise = null; throw error; });
  }
  return whatsappSchemaPromise;
}

// Runtime diagnostics: never print credentials or secure document/payment URLs.
function waLog(event, details = {}) {
  const entry={time:new Date().toISOString(),event,details};
  waCounts[event]=(waCounts[event]||0)+1;
  waEvents.push(entry);if(waEvents.length>200)waEvents.shift();
  console.log('[WHATSAPP] ' + event + ' ' + JSON.stringify(details));
}
function waText(value) {
  let text=String(value || '');
  for(const secret of [WHATSAPP_ACCESS_TOKEN,WHATSAPP_APP_SECRET,WHATSAPP_VERIFY_TOKEN,FILE_URL_SECRET,LINK_SIGNING_SECRET,process.env.STUDYHALL_ADMIN_PASSWORD])if(secret)text=text.split(secret).join('[SECRET REDACTED]');
  return text.replace(/https?:\/\/[^\s]+/gi, '[URL REDACTED]').slice(0, 2000);
}
function waError(error) {
  return { code: error?.code, subcode: error?.error_subcode, type: error?.type,
    message: waText(error?.message || error?.title || ''), details: waText(error?.error_data?.details || ''), fbtrace_id: error?.fbtrace_id };
}
function waSkip(phone, eventKey, status) {
  waLog('SEND_SKIPPED', {phone, eventKey, status});
  return {success:false,status};
}
function waResponse(phone, eventKey, response, result) {
  const message = result?.messages?.[0];
  waLog(response.ok && message?.id ? 'SEND_ACCEPTED' : 'SEND_FAILED', {
    phone,eventKey,httpStatus:response.status,messageId:message?.id,metaStatus:message?.message_status,
    error:result?.error ? waError(result.error) : (!message?.id ? {message:'No message ID returned'} : undefined)
  });
}
async function waStartupChecks() {
  waLog('SECRET_CHECK', {accessToken:!!WHATSAPP_ACCESS_TOKEN,appSecret:!!WHATSAPP_APP_SECRET,verifyToken:!!WHATSAPP_VERIFY_TOKEN,
    phoneId:WHATSAPP_PHONE_NUMBER_ID,wabaId:WHATSAPP_BUSINESS_ACCOUNT_ID,graphVersion:WHATSAPP_GRAPH_VERSION,
    mode:process.env.WHATSAPP_MODE,testRecipients:String(process.env.WHATSAPP_TEST_RECIPIENTS||'').split(/[ ,;]+/).map(whatsappPhoneE164).filter(Boolean),
    routes:['/api/whatsapp/webhook','/webhook'],template:WHATSAPP_TEMPLATE_SERVICE_UPDATE});
  if (!WHATSAPP_ACCESS_TOKEN) return;
  const graphGet = async (path, event) => {
    try {
      const response = await fetch(`https://graph.facebook.com/${WHATSAPP_GRAPH_VERSION}/${path}`, {headers:{Authorization:`Bearer ${WHATSAPP_ACCESS_TOKEN}`},signal:AbortSignal.timeout(12000)});
      const data = await response.json();
      if (!response.ok) {waLog(event+'_FAILED',{httpStatus:response.status,error:waError(data.error)});return null;}
      return data;
    } catch (error) {waLog(event+'_FAILED',{error:waError(error)});return null;}
  };
  if (WHATSAPP_PHONE_NUMBER_ID) {
    const data=await graphGet(encodeURIComponent(WHATSAPP_PHONE_NUMBER_ID),'PHONE_CHECK');
    if(data)waLog('PHONE_CHECK_OK',{id:data.id,displayPhone:data.display_phone_number,webhook:data.webhook_configuration?.application});
  }
  if (WHATSAPP_BUSINESS_ACCOUNT_ID) {
    const data=await graphGet(encodeURIComponent(WHATSAPP_BUSINESS_ACCOUNT_ID)+'/subscribed_apps','WABA_CHECK');
    if(data){const apps=(data.data||[]).map(x=>({id:x.whatsapp_business_api_data?.id,name:x.whatsapp_business_api_data?.name}));
      const expected=process.env.WHATSAPP_APP_ID||'1696174098564960';
      waLog(apps.some(x=>x.id===expected)?'WABA_SUBSCRIPTION_ACTIVE':'WABA_SUBSCRIPTION_NOT_FOUND_ON_PAGE',{expected,apps,morePages:!!data.paging?.next});}
  }
}

function whatsappRecipientAllowed(phone){
  if(String(process.env.WHATSAPP_MODE||'').toLowerCase()!=='test')return true;
  return String(process.env.WHATSAPP_TEST_RECIPIENTS||'').split(/[ ,;]+/).map(whatsappPhoneE164).filter(Boolean).includes(phone);
}
function whatsappPhoneE164(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  return '';
}

async function saveWhatsAppConsent(phoneValue, displayName, branchId, source) {
  const phone = whatsappPhoneE164(phoneValue);
  if (!phone) return false;
  await ensureWhatsAppTables();
  await pool.execute(`INSERT INTO whatsapp_contacts (phone_e164,display_name,branch_id,consent_status,consent_source,consent_at,created_at,updated_at)
    VALUES (?,?,?,'Opted In',?,UTC_TIMESTAMP(),UTC_TIMESTAMP(),UTC_TIMESTAMP())
    ON DUPLICATE KEY UPDATE display_name=VALUES(display_name),branch_id=VALUES(branch_id),consent_status='Opted In',consent_source=VALUES(consent_source),consent_at=UTC_TIMESTAMP(),opted_out_at=NULL,updated_at=UTC_TIMESTAMP()`,
    [phone, cleanText(displayName, 200), cleanText(branchId, 160) || null, cleanText(source, 80) || 'Public form']);
  return true;
}

async function saveWhatsAppConsentSafely(phoneValue, displayName, branchId, source) {
  try { return await saveWhatsAppConsent(phoneValue, displayName, branchId, source); }
  catch (error) { console.error('Unable to record WhatsApp opt-in:', error.message); return false; }
}

async function sendWhatsAppSafely(options) {
  try { return await sendWhatsAppNotification(options); }
  catch (error) { console.error('WhatsApp notification failed:', error.message); return { success: false, status: 'Failed', error: error.message }; }
}

async function logWhatsAppMessage(data) {
  await ensureWhatsAppTables();
  const phone = whatsappPhoneE164(data.phone) || String(data.phone || '').replace(/\D/g, '').slice(0, 24) || 'unknown';
  await pool.execute(`INSERT INTO whatsapp_message_logs (provider_message_id,direction,phone_e164,display_name,event_key,message_text,message_status,provider_response)
    VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE message_status=VALUES(message_status),provider_response=VALUES(provider_response),updated_at=UTC_TIMESTAMP()`,
    [data.providerMessageId || null, data.direction || 'Outbound', phone, cleanText(data.displayName, 200) || null,
      cleanText(data.eventKey, 80) || null, cleanText(data.messageText, 4000) || null,
      cleanText(data.status, 40) || 'Queued', data.providerResponse ? JSON.stringify(data.providerResponse).slice(0, 60000) : null]);
}

async function sendWhatsAppNotification(optionsValue) {
  const options = optionsValue || {};
  const phone = whatsappPhoneE164(options.phone);
  const name = cleanText(options.name, 120) || 'Student';
  const messageText = cleanText(options.message, 1000);
  const eventKey = cleanText(options.eventKey, 80) || 'service_update';
  if (!phone) return waSkip(phone,eventKey,'Invalid Mobile');
  if(!whatsappRecipientAllowed(phone))return waSkip(phone,eventKey,'Test recipient blocked');
  await ensureWhatsAppTables();
  const [contacts] = await pool.execute(`SELECT consent_status FROM whatsapp_contacts WHERE phone_e164=? LIMIT 1`, [phone]);
  if (!contacts.length || contacts[0].consent_status !== 'Opted In') {
    await logWhatsAppMessage({ phone, displayName: name, eventKey, messageText, status: 'Skipped - No Consent' });
    return waSkip(phone,eventKey,'Skipped - No Consent');
  }
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID || !WHATSAPP_TEMPLATE_SERVICE_UPDATE) {
    await logWhatsAppMessage({ phone, displayName: name, eventKey, messageText, status: 'Not Configured' });
    return waSkip(phone,eventKey,'Not Configured');
  }
  const endpoint = `https://graph.facebook.com/${encodeURIComponent(WHATSAPP_GRAPH_VERSION)}/${encodeURIComponent(WHATSAPP_PHONE_NUMBER_ID)}/messages`;
  const payload = {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: phone, type: 'template',
    template: { name: WHATSAPP_TEMPLATE_SERVICE_UPDATE, language: { code: WHATSAPP_TEMPLATE_LANGUAGE },
      components: [{ type: 'body', parameters: [
        { type: 'text', text: name },
        { type: 'text', text: messageText || 'There is a new account update.' },
        { type: 'text', text: cleanText(options.reference, 120) || 'Studyhall account' }
      ] }] }
  };
  waLog('OUTGOING', {phone,eventKey,type:payload.type,text:waText(payload.text?.body || payload.interactive?.body?.text || payload.template?.components?.[0]?.parameters?.[1]?.text),template:payload.template?.name,choices:payload.interactive?.action?.buttons?.map(x=>x.reply?.title)||payload.interactive?.action?.sections?.flatMap(x=>x.rows?.map(r=>r.title)||[])});
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(endpoint, { method: 'POST', signal: controller.signal,
      headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload) });
    const result = await response.json().catch(() => ({}));
    waResponse(phone,eventKey,response,result);
    const providerMessageId = result?.messages?.[0]?.id || '';
    const status = response.ok && providerMessageId ? 'Sent to Meta' : 'Failed';
    await logWhatsAppMessage({ phone, displayName: name, eventKey, messageText, providerMessageId, status, providerResponse: result });
    return { success: status === 'Sent to Meta', status, providerMessageId, error: status === 'Sent to Meta' ? '' : (result?.error?.message || 'WhatsApp API returned no message ID or rejected the message.') };
  } catch (error) {
    waLog('SEND_EXCEPTION',{phone,eventKey,error:waError(error),note:'Check whether API acceptance was already logged before retrying'});
    await logWhatsAppMessage({ phone, displayName: name, eventKey, messageText, status: 'Failed', providerResponse: { error: error.name === 'AbortError' ? 'Request timed out' : error.message } });
    return { success: false, status: 'Failed', error: error.name === 'AbortError' ? 'WhatsApp API request timed out.' : error.message };
  } finally { clearTimeout(timeout); }
}

async function sendWhatsAppSessionMessage(phoneValue, name, eventKey, text, interactive = null) {
  const phone = whatsappPhoneE164(phoneValue);
  if(phone&&!whatsappRecipientAllowed(phone))return waSkip(phone,eventKey,'Test recipient blocked');
  if (!phone || !WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) return waSkip(phone,eventKey,'Not Configured');
  const payload = { messaging_product: 'whatsapp', recipient_type: 'individual', to: phone,
    type: interactive ? 'interactive' : 'text' };
  if (interactive) payload.interactive = interactive;
  else payload.text = { preview_url: true, body: text };
  waLog('OUTGOING', {phone,eventKey,type:payload.type,text:waText(payload.text?.body || payload.interactive?.body?.text || payload.template?.components?.[0]?.parameters?.[1]?.text),template:payload.template?.name,choices:payload.interactive?.action?.buttons?.map(x=>x.reply?.title)||payload.interactive?.action?.sections?.flatMap(x=>x.rows?.map(r=>r.title)||[])});
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`https://graph.facebook.com/${encodeURIComponent(WHATSAPP_GRAPH_VERSION)}/${encodeURIComponent(WHATSAPP_PHONE_NUMBER_ID)}/messages`, {
      method: 'POST', signal: controller.signal,
      headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await response.json().catch(() => ({}));
    waResponse(phone,eventKey,response,result);
    const providerMessageId = result?.messages?.[0]?.id || '';
    const status = response.ok && providerMessageId ? 'Sent to Meta' : 'Failed';
    await logWhatsAppMessage({ phone, displayName: name, eventKey, messageText: text,
      providerMessageId, status, providerResponse: result });
    return { success: status === 'Sent to Meta', status, providerMessageId, error: status === 'Sent to Meta' ? '' : (result?.error?.message || 'WhatsApp API returned no message ID or rejected the message.') };
  } catch (error) {
    waLog('SEND_EXCEPTION',{phone,eventKey,error:waError(error),note:'Check whether API acceptance was already logged before retrying'});
    await logWhatsAppMessage({ phone, displayName: name, eventKey, messageText: text, status: 'Failed',
      providerResponse: { error: error.name === 'AbortError' ? 'Request timed out' : error.message } });
    return { success: false, status: 'Failed', error: error.name === 'AbortError' ? 'WhatsApp API request timed out.' : error.message };
  } finally { clearTimeout(timeout); }
}

// v1.16.2: prospective student profile and staff-controlled manual chat.
const WA_COURSES = ['CA','UPSC','TNPSC','BANKING','RRB','UG NEET','PG NEET','SS NEET'];
const WA_GREETINGS = ['HI','HELLO','HEY','START','MENU','GOOD MORNING','GOOD AFTERNOON','GOOD EVENING'];
const WA_CHAT_ROW = { id:'WF:CHAT', title:'Chat with Admin', description:'Send your query to our team' };

async function waVisitorProfile(phone) {
  const [[profile]] = await pool.execute('SELECT course,manual_chat,chat_started_at FROM whatsapp_visitor_profiles WHERE phone_e164=?',[phone]);
  return profile || {};
}
async function waSendCourseMenu(phone,name) {
  await saveWhatsAppSession(phone,name,null,'Choosing Course');
  const text='Hi Aspirant! 👋\nWelcome to Wayforward Study Centre.\nWe would like to know the course you are currently pursuing or preparing for. Kindly select your course.';
  return sendWhatsAppSessionMessage(phone,name,'visitor_course_menu',text,{
    type:'list',body:{text},action:{button:'Select course',sections:[{title:'Courses',rows:WA_COURSES.map(course=>({id:'WF:COURSE:'+course,title:course}))},{title:'Need assistance?',rows:[WA_CHAT_ROW]}]}
  });
}
async function waStartVisitor(phone,name) {
  const profile=await waVisitorProfile(phone);
  // Do not ask any previously registered student, including former members, to identify their course again.
  if (!profile.course) {
    const [members]=await pool.execute("SELECT member_id FROM members WHERE REPLACE(REPLACE(REPLACE(mobile_number,'+',''),' ',''),'-','') IN (?,?) LIMIT 1",[phone,phone.slice(-10)]);
    if (!members.length) return waSendCourseMenu(phone,name);
  }
  await saveWhatsAppSession(phone,name,null,'Choosing Branch');
  return sendWhatsAppBranchMenu(phone,name);
}
async function waChooseCourse(phone,name,course) {
  const [[session]]=await pool.execute('SELECT conversation_state FROM whatsapp_sessions WHERE phone_e164=? AND expires_at>UTC_TIMESTAMP()',[phone]);
  if (session?.conversation_state!=='Choosing Course'||!WA_COURSES.includes(course)) {
    return sendWhatsAppSessionMessage(phone,name,'visitor_course_expired','Please reply HI and select a current course option.');
  }
  await pool.execute('INSERT INTO whatsapp_visitor_profiles (phone_e164,course) VALUES (?,?) ON DUPLICATE KEY UPDATE course=VALUES(course)',[phone,course]);
  await saveWhatsAppSession(phone,name,null,'Choosing Branch');
  return sendWhatsAppBranchMenu(phone,name);
}
async function waBeginManualChat(phone,name) {
  // Separate persistent mode: ordinary text and media must never be interpreted as payment or seat commands.
  await pool.execute('INSERT INTO whatsapp_visitor_profiles (phone_e164,manual_chat,chat_started_at) VALUES (?,1,UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE chat_started_at=IF(manual_chat=0,UTC_TIMESTAMP(),chat_started_at),manual_chat=1',[phone]);
  return sendWhatsAppSessionMessage(phone,name,'manual_chat_started','Thank you for contacting Wayforward Study Centre. Kindly drop your message or query here and wait for our admin to respond. Our team will get back to you shortly.');
}
async function waRecordEnquiry(phone,name,branchId,text,msgId) {
  const profile=await waVisitorProfile(phone);
  // Deterministic provider-event key protects against duplicate webhook deliveries, even concurrent ones.
  const inquiryId=msgId?'WQI-'+crypto.createHash('sha256').update(phone+'|'+msgId).digest('hex'):createBusinessId('WQI',branchId||'WF');
  await pool.execute(`INSERT INTO whatsapp_inquiries (inquiry_id,phone_e164,display_name,branch_id,inquiry_text,course,inquiry_status,created_at)
    VALUES (?,?,?,?,?,?,'New',UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE inquiry_id=inquiry_id`,[inquiryId,phone,name,branchId,text,profile.course||null]);
  return inquiryId;
}
async function waManualChatHistory(phoneValue) {
  await ensureWhatsAppTables();
  const phone=whatsappPhoneE164(phoneValue);
  if(!phone)throw new Error('Invalid WhatsApp number');
  const [rows]=await pool.execute(`SELECT provider_message_id AS messageId,CAST(id AS CHAR) AS logId,direction,message_text AS text,message_status AS status,event_key AS eventKey,created_at AS createdAt,
    CASE WHEN direction='Inbound' AND event_key='manual_chat_inbound' AND JSON_VALID(provider_response) THEN JSON_UNQUOTE(JSON_EXTRACT(provider_response,'$.mediaId')) ELSE NULL END AS mediaId
    FROM whatsapp_message_logs WHERE phone_e164=? ORDER BY id DESC LIMIT 100`,[phone]);
  return {success:true,phone,profile:await waVisitorProfile(phone),messages:rows.reverse().map(row=>({...row,createdAt:formatDateTimeForWeb(row.createdAt),hasMedia:!!row.mediaId&&row.mediaId!=='null',mediaId:undefined}))};
}
async function waManualChatReply(data) {
  await ensureWhatsAppTables();
  const phone=whatsappPhoneE164(data?.phone),text=cleanText(data?.text,4000);
  if(!phone||!text)throw new Error('Enter a valid contact and message.');
  if(Number((await waVisitorProfile(phone)).manual_chat)!==1)throw new Error('Manual chat has ended.');
  const [[contact]]=await pool.execute('SELECT display_name,consent_status,TIMESTAMPDIFF(SECOND,last_inbound_at,UTC_TIMESTAMP()) AS age FROM whatsapp_contacts WHERE phone_e164=?',[phone]);
  if(!contact||contact.age==null||Number(contact.age)<0||Number(contact.age)>=23*3600+55*60)throw new Error('The WhatsApp service window has expired. Wait for the student to message again.');
  const result=await sendWhatsAppSessionMessage(phone,contact.display_name,'manual_chat_reply',text);
  if(!result.success)throw new Error(result.error||result.status||'Message was not accepted by Meta');
  return result;
}
async function waEndManualChat(phoneValue) {
  await ensureWhatsAppTables();
  const phone=whatsappPhoneE164(phoneValue);if(!phone)throw new Error('Invalid WhatsApp number');
  await pool.execute('UPDATE whatsapp_visitor_profiles SET manual_chat=0 WHERE phone_e164=?',[phone]);
  // Keep any underlying payment/admission state intact. Next message resumes existing routing.
  return {success:true};
}
async function waManualChatMedia(data) {
  await ensureWhatsAppTables();
  const phone=whatsappPhoneE164(data?.phone),messageId=cleanText(data?.messageId,255);
  if(!phone||!messageId)throw new Error('Invalid message');
  const [[row]]=await pool.execute("SELECT provider_response FROM whatsapp_message_logs WHERE phone_e164=? AND provider_message_id=? AND direction='Inbound' AND event_key='manual_chat_inbound'",[phone,messageId]);
  let mediaId;try{mediaId=JSON.parse(row?.provider_response||'{}').mediaId;}catch(_){}
  if(!mediaId)throw new Error('No attachment on this message');
  const file=await admissionMedia(mediaId);
  return {success:true,mime:file.mime,base64:admissionFileDecrypt(file.encrypted).toString('base64')};
}

const WHATSAPP_LOCATION_MENU = [
  { key: 'uraiyur', label: 'Trichy - Uraiyur', match: /uraiyur/i },
  { key: 'thillai', label: 'Trichy - Thillainagar', match: /thillai/i },
  { key: 'salem', label: 'Salem', match: /salem/i },
  { key: 'bangalore', label: 'Bangalore', match: /bangalore|bengaluru/i },
  { key: 'tanjore', label: 'Tanjore', match: /tanjore|thanjavur/i }
];

async function sendWhatsAppBranchMenu(phone, name) {
  const active = await getActiveBranches();
  const rows = WHATSAPP_LOCATION_MENU.map(location => {
    const branch = active.find(item => location.match.test(`${item.branchName} ${item.city || ''}`));
    return branch ? { id: `WF:BRANCH:${branch.branchId}`, title: location.label,
      description: `${branch.city || location.label} · Monthly ₹${Number(branch.monthlyFee).toLocaleString('en-IN')} · Deposit ₹${Number(branch.refundableDeposit).toLocaleString('en-IN')}` } : null;
  }).filter(Boolean);
  rows.push(WA_CHAT_ROW);
  return sendWhatsAppSessionMessage(phone, name, 'walkin_branch_menu',
    'Welcome to Wayforward Study Centre. Please select your branch or chat with our admin.', {
      type: 'list', body: { text: 'Choose your study centre branch or chat with our admin:' },
      action: { button: 'Branch / Chat', sections: [{ title: 'Available options', rows }] }
    });
}

async function saveWhatsAppSession(phone, name, branchId, state) {
  await pool.execute(`INSERT INTO whatsapp_sessions (phone_e164,display_name,branch_id,conversation_state,updated_at,expires_at)
    VALUES (?,?,?,?,UTC_TIMESTAMP(),DATE_ADD(UTC_TIMESTAMP(),INTERVAL 24 HOUR))
    ON DUPLICATE KEY UPDATE display_name=VALUES(display_name),branch_id=VALUES(branch_id),conversation_state=VALUES(conversation_state),updated_at=UTC_TIMESTAMP(),expires_at=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 24 HOUR)`,
    [phone, cleanText(name, 200) || 'WhatsApp visitor', branchId || null, state]);
}

async function sendWhatsAppWalkInChoices(phone, name, branchId) {
  const branch = await getBranch(pool, branchId);
  if (!branch || branch.status !== 'Active') {
    await saveWhatsAppSession(phone, name, null, 'Idle');
    return sendWhatsAppSessionMessage(phone, name, 'walkin_branch_unavailable', 'That branch is not currently available. Please type Hi to choose an available branch.');
  }
  const monthlyFee = Number(branch.monthlyFee || DEFAULT_MONTHLY_FEE);
  const deposit = Number(branch.refundableDeposit || DEFAULT_DEPOSIT);
  const text = `${branch.branchName}\nMonthly subscription: ₹${monthlyFee.toLocaleString('en-IN')} per month\nRefundable deposit: ₹${deposit.toLocaleString('en-IN')}\nDaily walk-in: ₹${DAILY_FEE}\n\nChoose what you need:`;
  await saveWhatsAppSession(phone, name, branchId, 'Branch Selected');
  return sendWhatsAppSessionMessage(phone, name, 'walkin_service_choices', text, {
    type: 'button', body: { text }, action: { buttons: [
      { type: 'reply', reply: { id: 'WF:ACTION:enquiry', title: 'Just Enquiry' } },
      { type: 'reply', reply: { id: 'WF:ACTION:daily', title: 'Daily Walk-in' } },
      { type: 'reply', reply: { id: 'WF:ACTION:monthly', title: 'Monthly Subscription' } }
    ] }
  });
}

// Read-only availability, using the same seat status as admin seat allocation.
async function sendWhatsAppMonthlySeats(phone, name, branch) {
  const seats = (await getAvailableSeats(branch.branchId)).map(row => row.seatNumber)
    .filter(number => Number.isInteger(number) && number > 0);
  const header = `Monthly Subscription – ${branch.branchName}\nMonthly fee: ₹${Number(branch.monthlyFee || DEFAULT_MONTHLY_FEE).toLocaleString('en-IN')}\nRefundable deposit: ₹${Number(branch.refundableDeposit || DEFAULT_DEPOSIT).toLocaleString('en-IN')}\nAvailable seats: ${seats.length}`;
  const buttons = seats.length ? [
    { type: 'reply', reply: { id: `WF:ACTION:register:${branch.branchId}`, title: 'Registration' } },
    { type: 'reply', reply: { id: `WF:ACTION:later:${branch.branchId}`, title: 'Next Time' } }
  ] : [
    { type: 'reply', reply: { id: `WF:WAIT:${branch.branchId}`, title: 'Join Waiting List' } },
    { type: 'reply', reply: { id: `WF:ACTION:change:${branch.branchId}`, title: 'Change Branch' } },
    { type: 'reply', reply: { id: `WF:ACTION:later:${branch.branchId}`, title: 'Next Time' } }
  ];
  const footer = seats.length ? 'Seat availability is subject to admin confirmation. No seat is reserved. Would you like to register?' : 'No seats are currently available. Join the waiting list, choose another branch, or visit us next time.';
  const text = `${header}\n\n${seats.length ? 'Seat numbers: ' + seats.join(', ') + '\n\n' : ''}${footer}`;
  await saveWhatsAppSession(phone, name, branch.branchId, 'Awaiting Registration Choice');
  // WhatsApp interactive body limit is 1024 characters. For large branches,
  // send all seat numbers in bounded text messages before the choice buttons.
  let body = text;
  if (text.length > 1024) {
    let chunk = `${header}\n\nSeat numbers: `;
    for (const number of seats) {
      const token = String(number);
      if (chunk.length + token.length + 2 > 950) {
        const sent = await sendWhatsAppSessionMessage(phone, name, 'walkin_monthly_seat_list', chunk);
        if (!sent.success) return sent;
        chunk = 'Seat numbers (continued): ';
      }
      chunk += (chunk.endsWith(': ') ? '' : ', ') + token;
    }
    const sent = await sendWhatsAppSessionMessage(phone, name, 'walkin_monthly_seat_list', chunk);
    if (!sent.success) return sent;
    body = `${branch.branchName}\nAvailable seats: ${seats.length}\n\n${footer}`;
  }
  return sendWhatsAppSessionMessage(phone, name, 'walkin_monthly_availability', body, {
    type: 'button', body: { text: body }, action: { buttons }
  });
}

async function handleWhatsAppWalkInAction(phone, name, actionKey, msgId) {
  const [sessions] = await pool.execute(`SELECT branch_id AS branchId,conversation_state AS conversationState
    FROM whatsapp_sessions WHERE phone_e164=? AND expires_at>UTC_TIMESTAMP() LIMIT 1`, [phone]);
  const session = sessions[0];
  const separator = actionKey.indexOf(':');
  const choice = separator < 0 ? actionKey : actionKey.slice(0, separator);
  const choiceBranch = separator < 0 ? '' : actionKey.slice(separator + 1);
  if (['register', 'later', 'change'].includes(choice)) {
    if (!session?.branchId || session.conversationState !== 'Awaiting Registration Choice' || choiceBranch !== session.branchId) {
      return sendWhatsAppSessionMessage(phone, name, 'walkin_choice_expired', 'This option is no longer active. Please type Hi to start again.');
    }
    if (choice === 'later') {
      await saveWhatsAppSession(phone, name, null, 'Idle');
      return sendWhatsAppSessionMessage(phone, name, 'walkin_next_time', 'Thank you for your interest in Wayforward Study Centre! We look forward to welcoming you. Type Hi anytime to check availability again.');
    }
    if (choice === 'change') {
      await saveWhatsAppSession(phone, name, null, 'Choosing Branch');
      return sendWhatsAppBranchMenu(phone, name);
    }
  }
  if (['pay_full','pay_fee','pay_partial','pay_later'].includes(choice) && (!session?.branchId || session.conversationState !== 'Awaiting Payment Choice' || choiceBranch !== session.branchId)) {
    return sendWhatsAppSessionMessage(phone, name, 'walkin_choice_expired', 'This option is no longer active. Please type Hi to start again.');
  }
  if (!session?.branchId) return sendWhatsAppBranchMenu(phone, name);
  const branch = await getBranch(pool, session.branchId);
  if (!branch || branch.status !== 'Active') return sendWhatsAppSessionMessage(phone, name, 'walkin_branch_unavailable', 'That branch is not currently available. Type Hi to choose another branch.');
  if (actionKey === 'enquiry') {
    if(session.conversationState!=='Branch Selected')return sendWhatsAppSessionMessage(phone,name,'walkin_choice_expired','This option is no longer active. Reply HI to start again.');
    await waRecordEnquiry(phone,name,branch.branchId,'Just Enquiry',msgId);
    await saveWhatsAppSession(phone,name,branch.branchId,'Idle');
    return sendWhatsAppSessionMessage(phone,name,'walkin_enquiry_received','Thank you for your interest in Wayforward Study Centre. Our team will contact you shortly regarding your enquiry.');
  }
  if (actionKey === 'monthly') return admissionSeatPrompt(phone, name, branch);
  if (choice === 'register') {
    const seats = await getAvailableSeats(branch.branchId);
    if (!seats.some(row => Number.isInteger(row.seatNumber) && row.seatNumber > 0)) return sendWhatsAppMonthlySeats(phone, name, branch);
    return admissionSeatPrompt(phone, name, branch);
  }
  if (choice === 'pay_full' || choice === 'pay_fee') {
    const fee = Number(branch.monthlyFee ?? DEFAULT_MONTHLY_FEE);
    const deposit = Number(branch.refundableDeposit ?? DEFAULT_DEPOSIT);
    return admissionSubmitPreference(phone,name,branch,choice==='pay_full'?'Fee + Deposit':'Monthly Fee Only',choice==='pay_full'?fee+deposit:fee);
  }
  if (choice === 'pay_later') return admissionSubmitPreference(phone,name,branch,'Pay Later',0);
  if (choice === 'pay_partial') {
    await saveWhatsAppSession(phone, name, branch.branchId, 'Awaiting Partial Amount');
    return sendWhatsAppSessionMessage(phone, name, 'walkin_partial_amount', 'Please enter the amount you propose to pay in rupees (for example, 1000). Do not pay yet.');
  }
  if (actionKey === 'daily') return dwStart(phone,name,branch);
  return sendWhatsAppBranchMenu(phone, name);
}

async function sendFeeReminderWhatsApp(reminderIdValue) {
  const reminderId = cleanText(reminderIdValue, 160);
  if (!reminderId) throw new Error('Reminder ID is required.');
  const [rows] = await pool.execute(`SELECT reminder_id AS reminderId,member_id AS memberId,student_name AS studentName,mobile_number AS mobileNumber,expiry_date AS expiryDate,amount_due AS amountDue,reminder_type AS reminderType,message,branch_id AS branchId FROM fee_reminders WHERE reminder_id=? LIMIT 1`, [reminderId]);
  if (!rows.length) throw new Error('Reminder was not found.');
  const row = rows[0];
  const [[m]]=await pool.execute('SELECT * FROM members WHERE member_id=?',[row.memberId]);const offer=m&&await wpOffer(m,'fee',dateKeyInZone().slice(0,7));const result=offer?await admissionDispatch(offer.event):{success:false,status:'No eligible outstanding payment'};
  if (result.success) await pool.execute(`UPDATE fee_reminders SET delivery_status='Sent by WhatsApp API',sent_date=UTC_TIMESTAMP(),remarks='Sent by WhatsApp Cloud API',last_updated=UTC_TIMESTAMP() WHERE reminder_id=?`, [reminderId]);
  else if (result.status === 'Skipped - No Consent') await pool.execute(`UPDATE fee_reminders SET delivery_status='Skipped',remarks='Recipient has not opted in to WhatsApp service updates.',last_updated=UTC_TIMESTAMP() WHERE reminder_id=?`, [reminderId]);
  else if (result.status === 'Failed') await pool.execute(`UPDATE fee_reminders SET delivery_status='Failed',remarks=?,last_updated=UTC_TIMESTAMP() WHERE reminder_id=?`, [cleanText(result.error, 1500) || 'WhatsApp delivery failed.', reminderId]);
  return result;
}

async function sendQueuedFeeReminderWhatsApp(branchIdValue) {
  const branchId = cleanText(branchIdValue, 40);
  if (!branchId) throw new Error('Select a branch.');
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID || !WHATSAPP_TEMPLATE_SERVICE_UPDATE) throw new Error('WhatsApp Cloud API and the approved service-update template are not configured.');
  const [rows] = await pool.execute(`SELECT reminder_id AS reminderId FROM fee_reminders WHERE branch_id=? AND delivery_status='Queued' ORDER BY expiry_date,student_name LIMIT 50`, [branchId]);
  const results = [];
  for (const row of rows) results.push({ reminderId: row.reminderId, ...(await sendFeeReminderWhatsApp(row.reminderId)) });
  return { success: true, sentCount: results.filter(row => row.success).length, attemptedCount: results.length, results };
}

async function sendRenewalIntentWhatsApp(requestIdValue) {
  const requestId = cleanText(requestIdValue, 160);
  const [rows] = await pool.execute(`SELECT r.request_id AS requestId,r.member_id AS memberId,r.student_name AS studentName,r.mobile_number AS mobileNumber,r.seat_number AS seatNumber,r.renewal_month AS renewalMonth,r.current_expiry AS currentExpiry,r.monthly_fee AS monthlyFee FROM renewal_intents r WHERE r.request_id=? LIMIT 1`, [requestId]);
  if (!rows.length) throw new Error('Renewal request was not found.');
  const row = rows[0], month = dateValueKey(row.renewalMonth).slice(0, 7);
  const [[m]]=await pool.execute('SELECT * FROM members WHERE member_id=?',[row.memberId]);const offer=m&&await wpOffer(m,'fee',month);return offer?admissionDispatch(offer.event):{success:false,status:'No eligible outstanding payment'};
}

async function getWhatsAppCenterData() {
  await ensureWhatsAppTables();
  const [[counts]] = await pool.query(`SELECT COUNT(*) AS totalContacts,SUM(consent_status='Opted In') AS optedIn,SUM(consent_status='Opted Out') AS optedOut FROM whatsapp_contacts`);
  const [rows] = await pool.query(`SELECT provider_message_id AS providerMessageId,direction,phone_e164 AS phone,display_name AS displayName,event_key AS eventKey,message_text AS messageText,message_status AS status,created_at AS createdAt FROM whatsapp_message_logs ORDER BY id DESC LIMIT 100`);
  const [inquiries] = await pool.query(`SELECT inquiry_id AS inquiryId,phone_e164 AS phone,display_name AS displayName,branch_id AS branchId,inquiry_text AS inquiryText,course,inquiry_status AS status,created_at AS createdAt FROM whatsapp_inquiries ORDER BY id DESC LIMIT 100`);
  const [manualChats]=await pool.query(`SELECT p.phone_e164 AS phone,p.course,p.chat_started_at AS startedAt,c.display_name AS displayName,c.last_inbound_at AS lastInboundAt
    FROM whatsapp_visitor_profiles p LEFT JOIN whatsapp_contacts c ON c.phone_e164 COLLATE utf8mb4_unicode_ci=p.phone_e164 COLLATE utf8mb4_unicode_ci
    WHERE p.manual_chat=1 ORDER BY c.last_inbound_at DESC LIMIT 200`);
  return { success: true, manualChats:manualChats.map(row=>({...row,startedAt:formatDateTimeForWeb(row.startedAt),lastInboundAt:formatDateTimeForWeb(row.lastInboundAt)})), configured: Boolean(WHATSAPP_ACCESS_TOKEN && WHATSAPP_PHONE_NUMBER_ID && WHATSAPP_VERIFY_TOKEN && WHATSAPP_APP_SECRET && WHATSAPP_TEMPLATE_SERVICE_UPDATE),
    config: { accessToken: Boolean(WHATSAPP_ACCESS_TOKEN), phoneNumberId: WHATSAPP_PHONE_NUMBER_ID, businessAccountId: WHATSAPP_BUSINESS_ACCOUNT_ID, verifyToken: Boolean(WHATSAPP_VERIFY_TOKEN), appSecret: Boolean(WHATSAPP_APP_SECRET), template: WHATSAPP_TEMPLATE_SERVICE_UPDATE || '', graphVersion: WHATSAPP_GRAPH_VERSION },
    contacts: { total: Number(counts?.totalContacts || 0), optedIn: Number(counts?.optedIn || 0), optedOut: Number(counts?.optedOut || 0) },
    logs: rows.map(row => ({ ...row, createdAt: formatDateTimeForWeb(row.createdAt) })),
    inquiries: inquiries.map(row => ({ ...row, createdAt: formatDateTimeForWeb(row.createdAt) })) };
}

async function handleWhatsAppInboundMessage(message) {
  const phone = whatsappPhoneE164(message.from);
  if (!phone||!whatsappRecipientAllowed(phone)) {waLog('INCOMING_BLOCKED',{from:message.from,reason:!phone?'Invalid mobile':'Test recipient blocked'});return;}
  const incoming = cleanText(message.text || message.button || '', 2000);
  const interactiveId = cleanText(message.interactiveId, 220);
  const name = cleanText(message.name, 200) || 'WhatsApp contact';
  const msgId = cleanText(message.id, 255);
  waLog('INCOMING',{phone,messageId:msgId,text:waText(incoming),interactiveId,hasMedia:!!message.mediaId});
  await ensureWhatsAppTables();
  // Complete schema preflight before recording a message as seen.
  // A failed migration must not consume a retryable inbound event.
  await ensureAdmissionTables();
  if (msgId) {
    const [seen] = await pool.execute(`SELECT id FROM whatsapp_message_logs WHERE provider_message_id=? LIMIT 1`, [msgId]);
    if (seen.length) {waLog('INCOMING_DUPLICATE',{messageId:msgId});return;}
  }
  await pool.execute(`INSERT INTO whatsapp_contacts (phone_e164,display_name,consent_status,last_inbound_at,created_at,updated_at) VALUES (?,?, 'Not Opted In',UTC_TIMESTAMP(),UTC_TIMESTAMP(),UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE display_name=IF(VALUES(display_name)='',display_name,VALUES(display_name)),last_inbound_at=UTC_TIMESTAMP(),updated_at=UTC_TIMESTAMP()`, [phone, name]);
  const visitor=await waVisitorProfile(phone);
  const manual=Number(visitor.manual_chat)===1;
  await logWhatsAppMessage({ phone, displayName: name, eventKey: manual?'manual_chat_inbound':'inbound', messageText: incoming || (message.mediaId?'[Attachment]':message.messageType?'['+cleanText(message.messageType,40)+']':''), providerMessageId: msgId, direction: 'Inbound', status: 'Received',providerResponse:manual&&message.mediaId?{mediaId:message.mediaId}:null });
  const normalized = incoming.trim().toUpperCase().replace(/[.!?]+$/g, '');
  if ((manual?['STOP','UNSUBSCRIBE']:['STOP','UNSUBSCRIBE','CANCEL','END','QUIT']).includes(normalized)) {
    await pool.execute(`UPDATE whatsapp_contacts SET consent_status='Opted Out',opted_out_at=UTC_TIMESTAMP(),consent_source='WhatsApp STOP reply',updated_at=UTC_TIMESTAMP() WHERE phone_e164=?`, [phone]);
    if(manual)await waEndManualChat(phone);
    await saveWhatsAppSession(phone,name,null,'Idle');
    return sendWhatsAppSessionMessage(phone,name,'opt_out_ack','Your WhatsApp reminders have been stopped. Reply HI if you need assistance.');
  }
  if(manual)return; // no bot replies or payment routing while a staff chat is open
  if(interactiveId.startsWith('WF:WAIT:'))return waOps().join(phone,name,interactiveId.slice(8));
  if(interactiveId==='WF:CHAT'||normalized==='CHAT')return waBeginManualChat(phone,name);
  if(interactiveId.startsWith('WF:COURSE:'))return waChooseCourse(phone,name,interactiveId.slice('WF:COURSE:'.length));
  try{await ensureAdmissionTables();if(await dwInbound(phone,name,message,interactiveId))return;if(await subInbound(phone,name,normalized))return;if(await a151Inbound(phone,name,message,normalized,interactiveId))return;if(await wpAdmissionInbound(phone,name,message,normalized,interactiveId))return;if(await wpInbound(phone,name,message,normalized,interactiveId))return;}catch(e){waLog('PAYMENT_INBOUND_FAILED',{error:waError(e)});if(interactiveId.startsWith('WP')||!['HI','HELLO','HEY','START','MENU','GOOD MORNING','GOOD AFTERNOON','GOOD EVENING'].includes(normalized))throw e;}
  if (WA_GREETINGS.includes(normalized)) return waStartVisitor(phone,name);
  await ensureAdmissionTables();
  if (await admissionDocInbound(phone,name,message,normalized)) return;
  if (message.mediaId) {
    if (await admissionReceiveReceipt(phone,name,message)) return;
    return sendWhatsAppSessionMessage(phone,name,'unmatched_media','We could not match this upload to a pending payment or document. Please contact your branch or reply PHOTO for student photograph upload.');
  }
  if (interactiveId.startsWith('WF:BRANCH:')) {
    return sendWhatsAppWalkInChoices(phone, name, interactiveId.slice('WF:BRANCH:'.length));
  }
  if (interactiveId.startsWith('WF:ACTION:')) {
    return handleWhatsAppWalkInAction(phone, name, interactiveId.slice('WF:ACTION:'.length),msgId);
  }

  const [sessions] = await pool.execute(`SELECT branch_id AS branchId,conversation_state AS conversationState
    FROM whatsapp_sessions WHERE phone_e164=? AND expires_at>UTC_TIMESTAMP() LIMIT 1`, [phone]);
  const session = sessions[0];
  if (session?.conversationState === 'Awaiting Partial Amount') {
    const branch = await getBranch(pool, session.branchId);
    if (!branch) return sendWhatsAppBranchMenu(phone, name);
    const amount = Number(incoming);
    const total = Number(branch.monthlyFee ?? DEFAULT_MONTHLY_FEE) + Number(branch.refundableDeposit ?? DEFAULT_DEPOSIT);
    if (!/^\d+(?:\.\d{1,2})?$/.test(incoming) || !Number.isFinite(amount) || amount <= 0 || amount >= total) {
      return sendWhatsAppSessionMessage(phone, name, 'walkin_partial_invalid', `Please enter a valid partial payment amount greater than zero and below ₹${total}.`);
    }
    return admissionSubmitPreference(phone,name,branch,'Partial Payment',amount);
  }
  if (session?.conversationState === 'Awaiting Enquiry' && incoming) {
    const inquiryId = await waRecordEnquiry(phone,name,session.branchId,incoming,msgId);
    await saveWhatsAppSession(phone, name, session.branchId, 'Idle');
    return sendWhatsAppSessionMessage(phone, name, 'walkin_enquiry_received',
      `Thank you. Your enquiry (${inquiryId}) has been sent to our ${session.branchId ? 'branch team' : 'team'}. We will contact you shortly.`);
  }

  if (['YES','Y','RENEW','1','NO','N','NOT INTERESTED','2'].includes(normalized)) {
  const localPhone = phone.slice(2);
  const [members] = await pool.execute(`SELECT member_id AS memberId,student_name AS studentName,mobile_number AS mobileNumber FROM members WHERE REPLACE(REPLACE(REPLACE(mobile_number,'+',''),' ',''),'-','') IN (?,?) ORDER BY last_updated DESC LIMIT 1`, [localPhone, phone]);
    if (members.length) {
      const [intents] = await pool.execute(`SELECT request_id AS requestId,branch_id AS branchId FROM renewal_intents WHERE member_id=? AND interest_status IN ('Response Pending','No Response','Interested to Renew') ORDER BY renewal_month DESC,last_updated DESC LIMIT 1`, [members[0].memberId]);
      if (intents.length) {
        const interestStatus = ['YES','Y','RENEW','1'].includes(normalized) ? 'Interested to Renew' : 'Not Interested';
        await pool.execute(`UPDATE renewal_intents SET interest_status=?,response_date=UTC_TIMESTAMP(),response_source='WhatsApp',whatsapp_message_id=?,remarks=CONCAT(COALESCE(remarks,''),?),last_updated=UTC_TIMESTAMP() WHERE request_id=?`,
          [interestStatus, msgId || null, `\nWhatsApp reply: ${incoming}`, intents[0].requestId]);
        await pool.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'WhatsApp Reply','Renewal Intent',?,?,'WhatsApp')`, [createBusinessId('LOG', intents[0].branchId), intents[0].branchId, intents[0].requestId, `${members[0].memberId} replied ${interestStatus}`]);
        return sendWhatsAppNotification({ phone, name: members[0].studentName, eventKey: 'renewal_reply_ack', message: `Thank you. Your renewal response has been recorded as ${interestStatus}.`, reference: members[0].memberId });
      }
    }
    return;
  }
  return waStartVisitor(phone,name);
}

async function processWhatsAppWebhook(payload) {
  for (const entry of payload?.entry || []) for (const change of entry?.changes || []) {
    const value = change?.value || {};
    if(value.metadata?.phone_number_id && String(value.metadata.phone_number_id)!==WHATSAPP_PHONE_NUMBER_ID){waLog('WEBHOOK_PHONE_MISMATCH',{received:value.metadata.phone_number_id,expected:WHATSAPP_PHONE_NUMBER_ID});continue;}
    const contacts = new Map((value.contacts || []).map(item => [item.wa_id, item.profile?.name || '']));
    for (const message of value.messages || []) {
      const text = message.text?.body || message.button?.text || message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || message.image?.caption || message.document?.caption || '';
      const interactiveId = message.interactive?.button_reply?.id || message.interactive?.list_reply?.id || message.button?.payload || '';
      waLog('INCOMING_EVENT',{from:message.from,messageId:message.id,type:message.type});
      await handleWhatsAppInboundMessage({ from: message.from, id: message.id, text, interactiveId, name: contacts.get(message.from), messageType:message.type, mediaId: message.image?.id || message.document?.id || null });
    }
    for (const status of value.statuses || []) if (status.id) {
      const state = status.status === 'failed' ? 'Failed' : status.status === 'read' ? 'Read' : status.status === 'delivered' ? 'Delivered' : status.status === 'sent' ? 'Sent' : 'Updated';
      waLog(status.status==='failed'?'DELIVERY_FAILED':'MESSAGE_STATUS',{messageId:status.id,recipient:status.recipient_id,status:status.status,timestamp:status.timestamp,errors:(status.errors||[]).map(waError)});
      await ensureWhatsAppTables();
      const [updated]=await pool.execute(`UPDATE whatsapp_message_logs SET message_status=?,provider_response=?,updated_at=UTC_TIMESTAMP() WHERE provider_message_id=?`, [state, JSON.stringify(status).slice(0, 60000), status.id]);
      if(!updated.affectedRows)waLog('STATUS_NO_MATCHING_LOG',{messageId:status.id,status:status.status});
    }
  }
}

app.get(['/api/whatsapp/webhook','/webhook'], (req, res) => {
  if(!whatsappWebhooksEnabled)return res.sendStatus(503);
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const ok=mode==='subscribe' && !!WHATSAPP_VERIFY_TOKEN && token===WHATSAPP_VERIFY_TOKEN && typeof challenge==='string';
  waLog('WEBHOOK_VERIFY',{path:req.path,ok,mode,tokenPresent:!!token});
  if(ok)return res.status(200).type('text/plain').send(challenge);
  return res.sendStatus(403);
});

app.post(['/api/whatsapp/webhook','/webhook'], asyncRoute(async (req, res) => {
  if(!whatsappWebhooksEnabled)return res.sendStatus(503);
  waLog('WEBHOOK_POST',{path:req.path,signaturePresent:!!req.get('x-hub-signature-256'),bytes:req.rawBody?.length||0});
  if (!WHATSAPP_APP_SECRET) {waLog('WEBHOOK_SIGNATURE_FAILED',{reason:'App secret missing'});return res.status(503).json({ success: false, message: 'WhatsApp webhook signature verification is not configured.' });}
  const signature = String(req.get('x-hub-signature-256') || '');
  const expected = `sha256=${crypto.createHmac('sha256', WHATSAPP_APP_SECRET).update(req.rawBody || Buffer.alloc(0)).digest('hex')}`;
  const suppliedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (suppliedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)) {waLog('WEBHOOK_SIGNATURE_FAILED',{path:req.path,reason:'Invalid or missing signature'});return res.sendStatus(401);}
  waLog('WEBHOOK_SIGNED',{path:req.path,entries:req.body?.entry?.length||0});
  try {await processWhatsAppWebhook(req.body || {});} catch(error){waLog('WEBHOOK_PROCESS_FAILED',{error:waError(error)});return res.sendStatus(500);}
  waLog('WEBHOOK_PROCESSED',{path:req.path});
  return res.sendStatus(200);
}));

// WhatsApp pre-admission and post-admission workflows (v1.16.1).
const ADMISSION_FRONTEND = String(process.env.STUDYHALL_FRONTEND_URL || 'https://prasath09.github.io/studyhall').replace(/\/$/,'');
// Public registration forms are served by this backend, independently of GitHub Pages.
const PUBLIC_FORM_BASE = String(process.env.STUDYHALL_PUBLIC_FORM_URL || ADMISSION_FRONTEND).replace(/\/$/,'');
function simpleRegistrationUrl(r,seat=r.held_seat,joining=dateValueKey(r.joining_date)) {
  const u=new URL(PUBLIC_FORM_BASE+'/register.html');
  u.searchParams.set('branchId',r.branch_id);u.searchParams.set('seat',String(seat));u.searchParams.set('joiningDate',joining);return u.href;
}
function simpleRegistrationMessage(r,seat=r.held_seat,joining=dateValueKey(r.joining_date)) {
  return `Approved seat: ${seat}. Complete your registration: ${simpleRegistrationUrl(r,seat,joining)}\nUse the same mobile number as this WhatsApp chat. Final admission subject to staff verification.`;
}
const ADMISSION_UPI = '787457851@sbi';
let admissionSchemaPromise;
function ensureAdmissionTables() {
  if (!admissionSchemaPromise) admissionSchemaPromise = fs.readFile(path.join(__dirname,'schema.sql'),'utf8').then(async fullSql=>{
    const marker = '-- v1.14.0 WhatsApp admissions and student documents';
    const offset = fullSql.indexOf(marker);
    if (offset < 0) throw new Error('Admission schema section missing');
    // Strip full-line SQL comments before splitting the controlled DDL file.
    // A semicolon inside a comment is not a statement delimiter.
    const sql = fullSql.slice(offset + marker.length).replace(/^[ \t]*--[^\r\n]*$/gm, '');
    for (const statement of sql.split(';').map(s=>s.trim()).filter(Boolean)) await pool.query(statement);
  }).catch(e=>{admissionSchemaPromise=null;throw e});
  return admissionSchemaPromise;
}

function admissionToken(){return crypto.randomBytes(32).toString('hex')}
function admissionMoney(n){return Number(n).toFixed(2)}
function validMoney(n){return typeof n!=='boolean'&&n!==''&&n!=null&&Number.isFinite(Number(n))&&Number(n)>=0&&Math.abs(Number(n)*100-Math.round(Number(n)*100))<0.00001}
function admissionFileEncrypt(bytes){const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv('aes-256-gcm',crypto.createHash('sha256').update(FILE_URL_SECRET+'|admissions').digest(),iv);return Buffer.concat([iv, cipher.update(bytes),cipher.final(),cipher.getAuthTag()]).toString('base64')}
function admissionFileDecrypt(value){const b=Buffer.from(value,'base64'),d=crypto.createDecipheriv('aes-256-gcm',crypto.createHash('sha256').update(FILE_URL_SECRET+'|admissions').digest(),b.subarray(0,12));d.setAuthTag(b.subarray(-16));return Buffer.concat([d.update(b.subarray(12,-16)),d.final()])}
function validMedia(b,m){return (m==='image/jpeg'&&b[0]===255&&b[1]===216&&b[2]===255)||(m==='image/png'&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))||(m==='image/webp'&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')||(m==='application/pdf'&&b.toString('ascii',0,5)==='%PDF-')}
async function admissionMedia(mediaId){
  if (!/^\d+$/.test(String(mediaId))) throw new Error('Invalid media ID');
  const headers={Authorization:`Bearer ${WHATSAPP_ACCESS_TOKEN}`};
  const response=await fetch(`https://graph.facebook.com/${WHATSAPP_GRAPH_VERSION}/${mediaId}?phone_number_id=${WHATSAPP_PHONE_NUMBER_ID}`,{headers,signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw new Error('Media metadata download failed');
  const meta=await response.json(); const u=new URL(meta.url);
  if(u.protocol!=='https:'||!/(^|\.)(facebook\.com|fbcdn\.net|fbsbx\.com|whatsapp\.net)$/.test(u.hostname))throw new Error('Unexpected media host');
  if(Number(meta.file_size)>5*1024*1024)throw new Error('File exceeds 5 MB');
  const r=await fetch(u,{headers,redirect:'error',signal:AbortSignal.timeout(20000)});
  if(!r.ok)throw new Error('Media download failed');
  const chunks=[];let length=0;for await(const chunk of r.body){length+=chunk.length;if(length>5*1024*1024)throw new Error('File exceeds 5 MB');chunks.push(Buffer.from(chunk))}
  const bytes=Buffer.concat(chunks),mime=String(meta.mime_type||'').split(';')[0];
  if(!validMedia(bytes,mime))throw new Error('Unsupported or invalid image/PDF');
  return {mime,encrypted:admissionFileEncrypt(bytes)};
}
async function admissionAudit(c,r,action,description){await c.execute(`INSERT INTO audit_logs (log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,?,'WhatsApp Admission',?,?,'Staff')`,[createBusinessId('LOG',r.branch_id),r.branch_id,action,r.request_id,description])}
async function admissionQueue(c,id,r,event,text,ref=r.request_id){await c.execute(`INSERT IGNORE INTO wa_admission_outbox(event_id,phone,display_name,event_key,message_text,reference_id) VALUES (?,?,?,?,?,?)`,[id,r.phone,r.display_name||r.student_name||'Student',event,text,ref])}
async function admissionDispatch(id){
  const [claimed]=await pool.execute(`UPDATE wa_admission_outbox SET status='Sending',error_text=NULL WHERE event_id=? AND status IN ('Pending','Failed')`,[id]);if(!claimed.affectedRows)return;
  try{
    const [[r]]=await pool.execute('SELECT * FROM wa_admission_outbox WHERE event_id=?',[id]);
    const [[contact]]=await pool.execute('SELECT consent_status,TIMESTAMPDIFF(SECOND,last_inbound_at,UTC_TIMESTAMP()) AS age FROM whatsapp_contacts WHERE phone_e164=?',[r.phone]);
    if(r.event_key==='refund_initiated'){const info=await getMemberDepositData(r.reference_id);if(['Left','Terminated'].includes(info.member.membershipStatus)||info.deposit.depositStatus!=='Initiate Refund'||!id.endsWith(info.member.declaredEnd)||whatsappPhoneE164(info.member.mobileNumber)!==r.phone){await pool.execute("UPDATE wa_admission_outbox SET status='Cancelled' WHERE event_id=?",[id]);return {success:false,status:'Cancelled: stale refund initiation'};}}
    if(r.event_key==='subscription_confirmation'){const [[m]]=await pool.execute('SELECT * FROM members WHERE member_id=?',[r.reference_id]);const month=wpNextMonth(dateKeyInZone());const plan=m?await subPlan(pool,m):{};const [[reply]]=await pool.execute('SELECT response FROM subscription_responses WHERE member_id=? AND bill_month=?',[r.reference_id,month]);if(!m||m.membership_status!=='Active'||whatsappPhoneE164(m.mobile_number)!==r.phone||plan.requested_end||plan.declared_end&&dateValueKey(plan.declared_end)<month+'-01'||!id.endsWith(dateKeyInZone())||reply?.response&&!['Pending','Undecided'].includes(reply.response)){await pool.execute("UPDATE wa_admission_outbox SET status='Cancelled' WHERE event_id=?",[id]);return {success:false,status:'Cancelled: stale confirmation'};}}
    if(r.event_key==='document_reminder'){
      const [[profile]]=await pool.execute(`SELECT p.*,m.student_name,m.membership_status FROM wa_document_profiles p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci WHERE p.member_id=?`,[r.reference_id]);
      const [pending]=await pool.execute("SELECT kind FROM wa_student_documents WHERE member_id=? AND status IN ('Pending','Rejected')",[r.reference_id]);
      if(!profile||profile.paused||!['Active','Expired'].includes(profile.membership_status)||!pending.length||!id.endsWith(dateKeyInZone())){await pool.execute("UPDATE wa_admission_outbox SET status='Cancelled' WHERE event_id=?",[id]);return {success:false,status:'Cancelled – no longer pending'};}
      const token=await admissionFreshDocToken(profile);r.message_text=`Pending documentation: ${pending.map(x=>x.kind==='photo'?'photograph':'identity proof').join(' and ')}. Please upload at ${PUBLIC_FORM_BASE}/documents.html#token=${token}. Reply STOP to stop reminders.`;
      await pool.execute('UPDATE wa_admission_outbox SET message_text=? WHERE event_id=?',[r.message_text,id]);
    }
    if (r.message_text.includes('/register.html#waToken=')) {
      const [[a]]=await pool.execute('SELECT * FROM wa_admissions WHERE request_id=?',[r.reference_id]);
      if(!a||a.status!=='Form Sent'||!a.held_seat){await pool.execute("UPDATE wa_admission_outbox SET status='Cancelled' WHERE event_id=?",[id]);return {success:false,status:'Cancelled – registration no longer pending'};}
      r.message_text=simpleRegistrationMessage(a);
      await pool.execute('UPDATE wa_admission_outbox SET message_text=? WHERE event_id=?',[r.message_text,id]);
    }
    let result={success:false,status:'No consent'};
    if(contact?.consent_status==='Opted In'){
      if(r.event_key==='member_payment_offer') result=await wpDispatchOffer(r,contact);
      else if(['admission_approved','payment_followup','payment_part_verified','payment_target_updated'].includes(r.event_key)&&!r.message_text.includes('/register.html'))result=await wpAdmissionOffer(r,contact); 
      else if(contact.age!=null&&contact.age>=0&&contact.age<23*3600+55*60) result=await sendWhatsAppSessionMessage(r.phone,r.display_name,r.event_key,r.message_text);
      else result=await sendWhatsAppNotification({phone:r.phone,name:r.display_name,eventKey:r.event_key,message:r.message_text.replace(/\s+/g,' '),reference:r.reference_id});
    }
    await pool.execute('UPDATE wa_admission_outbox SET status=?,error_text=?,provider_message_id=? WHERE event_id=?',[result.success?'Sent':'Failed',result.success?null:result.error||result.status,result.providerMessageId||null,id]);
    return result;
  }catch(e){await pool.execute("UPDATE wa_admission_outbox SET status='Failed',error_text=? WHERE event_id=?",[String(e.message).slice(0,1000),id]);return {success:false,status:'Failed'}}
}
function a151Rows(seats,page){
  const all=seats.map(s=>Number(s.seatNumber)).filter(n=>Number.isInteger(n)&&n>0);
  const pages=Math.max(1,Math.ceil(all.length/7));page=Math.max(0,Math.min(pages-1,page));
  const rows=[{id:'A151:SEAT:ANY',title:'ANY AVAILABLE SEAT'},...all.slice(page*7,page*7+7).map(n=>({id:'A151:SEAT:'+n,title:'Seat No. '+n}))];
  if(page>0)rows.push({id:'A151:PAGE:'+(page-1),title:'Previous seats'});
  if(page+1<pages)rows.push({id:'A151:PAGE:'+(page+1),title:'More seats'});
  return {rows,page,pages};
}
async function a151List(phone,name,branch,page=0){
  const seats=await getAvailableSeats(branch.branchId);if(!seats.length)return sendWhatsAppMonthlySeats(phone,name,branch);
  const p=a151Rows(seats,page),text=`${branch.branchName}: ${seats.length} available seats. Select ANY or a seat (page ${p.page+1}/${p.pages}). Availability is subject to confirmation.`;
  return sendWhatsAppSessionMessage(phone,name,'seat_preferences',text,{type:'list',body:{text},action:{button:'View Available Seats',sections:[{title:'Select preferred seat',rows:p.rows}]}});
}
async function admissionSeatPrompt(phone,name,branch){
  await ensureAdmissionTables();
  const [[active]]=await pool.execute('SELECT request_id,status FROM wa_admissions WHERE active_phone=?',[phone]);if(active)return sendWhatsAppSessionMessage(phone,name,'admission_duplicate',`Your request ${active.request_id} is ${active.status}. Contact 7871617116 or reply PAY for an outstanding approved payment.`);
  await pool.execute(`INSERT INTO wa_admission_drafts(phone,branch_id,preferences) VALUES (?,?,'') ON DUPLICATE KEY UPDATE branch_id=VALUES(branch_id),preferences=''`,[phone,branch.branchId]);
  await saveWhatsAppSession(phone,name,branch.branchId,'Awaiting Seat Preferences');return a151List(phone,name,branch);
}
async function a151Confirm(phone,name,branch,choice){
  const seats=await getAvailableSeats(branch.branchId);if(!seats.length||choice!=='ANY'&&!seats.some(s=>String(s.seatNumber)===choice))return a151List(phone,name,branch);
  await pool.execute('UPDATE wa_admission_drafts SET preferences=? WHERE phone=? AND branch_id=?',[choice==='ANY'?'':choice,phone,branch.branchId]);
  await saveWhatsAppSession(phone,name,branch.branchId,'A151 Confirm');const text=`Thank you. Branch: ${branch.branchName}. Preferred seat: ${choice==='ANY'?'Any available seat':choice}. Proceed? By proceeding you agree to WhatsApp admission and service updates (reply STOP to opt out).`;
  return sendWhatsAppSessionMessage(phone,name,'seat_confirm',text,{type:'button',body:{text},action:{buttons:[{type:'reply',reply:{id:'A151:PROCEED',title:'Proceed'}},{type:'reply',reply:{id:'A151:EXIT',title:'See You Next Time'}}]}});
}
async function admissionPaymentMenu(phone,name,branch){
  const [[draft]]=await pool.execute('SELECT * FROM wa_admission_drafts WHERE phone=? AND branch_id=?',[phone,branch.branchId]);if(!draft)return admissionSeatPrompt(phone,name,branch);
  const fee=Number(branch.monthlyFee??DEFAULT_MONTHLY_FEE),dep=Number(branch.refundableDeposit??DEFAULT_DEPOSIT),day=dateKeyInZone(),due=monthlyBillAmount(day.slice(0,7),fee,day);
  const text=`Thank you for proceeding. ${branch.branchName}\nPreferred seat: ${draft.preferences||'ANY'}\nMonthly fee ₹${fee}; first-month fee ₹${due} (joining today ${day}); refundable deposit ₹${dep}. Total payable ₹${wpMoney(due+dep)}. Choose a payment option.`;
  await saveWhatsAppSession(phone,name,branch.branchId,'A151 Payment');
  return sendWhatsAppSessionMessage(phone,name,'admission_payment_preference',text,{type:'list',body:{text},action:{button:'Select Payment',sections:[{title:'Payment options',rows:[['UPI','UPI'],['CASH','Cash'],['CONTACT','Contact Admin'],['EXIT','See You Next Time']].map(([id,title])=>({id:'A151:'+id,title}))}]}});
}
async function a151Start(phone,name,branch,mode,message,request=''){
  const c=await pool.getConnection();let id,seat,fee,dep,day;try{await c.beginTransaction();
    const [[draft]]=await c.execute('SELECT * FROM wa_admission_drafts WHERE phone=? AND branch_id=? FOR UPDATE',[phone,branch.branchId]);if(!draft)throw new Error('Selection expired. Reply HI.');
    const [[active]]=await c.execute('SELECT request_id FROM wa_admissions WHERE active_phone=? FOR UPDATE',[phone]);if(active)throw new Error('An active registration already exists. Contact admin or reply PAY.');
    day=dateKeyInZone();const monthly=Number(branch.monthlyFee??DEFAULT_MONTHLY_FEE);fee=monthlyBillAmount(day.slice(0,7),monthly,day);dep=Number(branch.refundableDeposit??DEFAULT_DEPOSIT);id=createBusinessId('WAR',branch.branchId);
    if(mode==='CONTACT'){
      await c.execute('INSERT INTO wa_admissions(request_id,phone,active_phone,display_name,branch_id,preferences,preference,proposed_amount,monthly_fee,deposit_due,fee_due,remarks) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',[id,phone,phone,name,branch.branchId,draft.preferences,'Pay Later',0,monthly,dep,fee,'Contact Admin: '+request]);
    }else{
      const preferred=String(draft.preferences||'');if(preferred&&!/^\d+$/.test(preferred))throw new Error('Please select a seat again.');
      const [[available]]=await c.execute("SELECT seat_number FROM seats WHERE branch_id=? AND LOWER(status)='available'"+(preferred?' AND seat_number=?':'')+' ORDER BY seat_number LIMIT 1 FOR UPDATE',preferred?[branch.branchId,Number(preferred)]:[branch.branchId]);if(!available)throw new Error('Your preferred seat is no longer available. Reply HI to select again.');seat=available.seat_number;
      await c.execute("UPDATE seats SET status='Reserved',remarks=? WHERE branch_id=? AND seat_number=?",[`WA HOLD ${id}`,branch.branchId,seat]);
      await c.execute(`INSERT INTO wa_admissions(request_id,phone,active_phone,display_name,branch_id,preferences,preference,proposed_amount,monthly_fee,deposit_due,fee_due,fee_collect,deposit_collect,joining_date,held_seat,hold_until,status,remarks) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,IF(?='Cash',NULL,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 24 HOUR)),?,?)`,[id,phone,phone,name,branch.branchId,draft.preferences,'Fee + Deposit',fee+dep,monthly,dep,fee,fee,dep,day,seat,mode,mode==='Cash'?'Receipt Review':'Awaiting Payment','Customer selected '+mode]);
      if(mode==='Cash')await c.execute("INSERT INTO wa_admission_receipts(receipt_id,request_id,message_id,mime,encrypted_file) VALUES (?,?,?,'cash','')",[createBusinessId('WRP',branch.branchId),id,message.id||null]);
    }
    await admissionAudit(c,{branch_id:branch.branchId,request_id:id},'Customer Request',mode);await c.commit();
  }catch(e){await c.rollback();waLog('ADMISSION_SELECTION_FAILED',{error:waError(e)});return sendWhatsAppSessionMessage(phone,name,'admission_selection_error',e.code==='ER_DUP_ENTRY'?'You already have an active request. Contact admin.':e.code?'Unable to save your request. Please contact 7871617116.':e.message);}finally{c.release()}
  await saveWhatsAppSession(phone,name,branch.branchId,'Idle');
  const text=mode==='CONTACT'?`Request ${id} received and forwarded to our administrator. You will receive an update after review.`:mode==='Cash'?`Cash request ${id} received for ₹${wpMoney(fee+dep)}. Seat ${seat} provisionally reserved. Kindly wait for accounts admin approval. Your registration form will follow verification.`:`UPI request ${id} received. Seat ${seat} provisionally reserved for 24 hours. Fee ₹${fee}; deposit ₹${dep}; total ₹${wpMoney(fee+dep)}. Pay to UPI ${ADMISSION_UPI} and upload your payment slip in this chat. If already paid, do not pay again. Registration form follows accounts verification.`;
  return sendWhatsAppSessionMessage(phone,name,'admission_submitted',text);
}
async function a151Inbound(phone,name,message,normalized,interactiveId){
  const [[session]]=await pool.execute('SELECT branch_id,conversation_state FROM whatsapp_sessions WHERE phone_e164=? AND expires_at>UTC_TIMESTAMP()',[phone]);
  const state=session?.conversation_state||'',isNew=interactiveId.startsWith('A151:');if(!isNew&&!state.startsWith('A151 ')&&state!=='Awaiting Seat Preferences')return false;
  if(!isNew&&['HI','HELLO','HEY','START','MENU','GOOD MORNING','GOOD AFTERNOON','GOOD EVENING'].includes(normalized))return false;
  const branch=session&&await getBranch(pool,session.branch_id);if(!branch||branch.status!=='Active'){await sendWhatsAppSessionMessage(phone,name,'admission_expired','This selection expired. Reply HI to restart.');return true;}
  const action=interactiveId.slice(5);let result;
  if(isNew&&action==='EXIT'&&['A151 Confirm','A151 Payment','A151 Contact'].includes(state)){await saveWhatsAppSession(phone,name,null,'Idle');result=await sendWhatsAppSessionMessage(phone,name,'walkin_next_time','Thank you for your interest. See you next time! Reply HI anytime.');}
  else if(state==='Awaiting Seat Preferences'&&isNew&&/^PAGE:\d+$/.test(action))result=await a151List(phone,name,branch,Number(action.slice(5)));
  else if(state==='Awaiting Seat Preferences'&&(isNew&&/^SEAT:(ANY|\d+)$/.test(action)||!isNew&&/^(ANY|\d+)$/.test(normalized)))result=await a151Confirm(phone,name,branch,isNew?action.slice(5):normalized);
  else if(state==='A151 Confirm'&&isNew&&action==='PROCEED'){await saveWhatsAppConsent(phone,name,branch.branchId,'WhatsApp admission proceed opt-in');result=await admissionPaymentMenu(phone,name,branch);}
  else if(state==='A151 Payment'&&isNew&&['UPI','CASH'].includes(action))result=await a151Start(phone,name,branch,action==='CASH'?'Cash':'UPI',message);
  else if(state==='A151 Payment'&&isNew&&action==='CONTACT'){await saveWhatsAppSession(phone,name,branch.branchId,'A151 Contact');const text='Please call our administrator at +91 7871617116 or drop a request here.';result=await sendWhatsAppSessionMessage(phone,name,'contact_admin',text,{type:'button',body:{text},action:{buttons:[{type:'reply',reply:{id:'A151:DROP',title:'Drop a Request'}},{type:'reply',reply:{id:'A151:EXIT',title:'See You Next Time'}}]}});}
  else if(state==='A151 Contact'&&isNew&&action==='DROP'){await saveWhatsAppSession(phone,name,branch.branchId,'A151 Request');result=await sendWhatsAppSessionMessage(phone,name,'contact_request_prompt','Kindly type your request. Our administrator will review it.');}
  else if(state==='A151 Request'&&!isNew&&normalized&&!message.mediaId)result=await a151Start(phone,name,branch,'CONTACT',message,cleanText(message.text,1500));
  else if(state==='Awaiting Seat Preferences')result=await a151List(phone,name,branch);
  else result=await sendWhatsAppSessionMessage(phone,name,'admission_invalid_choice','Please select a current option from the menu, or reply HI to restart.');
  return true;
}
async function admissionSubmitPreference(phone,name,branch,preference,amount){
  await ensureAdmissionTables();const [[draft]]=await pool.execute('SELECT * FROM wa_admission_drafts WHERE phone=? AND branch_id=?',[phone,branch.branchId]);if(!draft)throw new Error('Seat selection expired. Type Hi to restart.');
  const id=createBusinessId('WAR',branch.branchId),fee=Number(branch.monthlyFee??DEFAULT_MONTHLY_FEE),dep=Number(branch.refundableDeposit??DEFAULT_DEPOSIT);
  try{await pool.execute(`INSERT INTO wa_admissions(request_id,phone,active_phone,display_name,branch_id,preferences,preference,proposed_amount,monthly_fee,deposit_due,fee_due) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,[id,phone,phone,name,branch.branchId,draft.preferences,preference,amount,fee,dep,fee]);}catch(e){if(e.code!=='ER_DUP_ENTRY')throw e;return sendWhatsAppSessionMessage(phone,name,'admission_duplicate','You already have an active registration request. Our team will contact you.');}
  await saveWhatsAppConsent(phone,name,branch.branchId,'WhatsApp admission preference opt-in');
  await saveWhatsAppSession(phone,name,branch.branchId,'Idle');
  return sendWhatsAppSessionMessage(phone,name,'admission_submitted',`Your registration request ${id} has been submitted. Our team will review your seat and payment preferences. Please do not make payment until you receive approval.`);
}
async function admissionGet(branch){await ensureAdmissionTables();const [requests]=await pool.execute(`SELECT r.*,COALESCE(p.fee_paid,0) AS fee_paid,COALESCE(p.deposit_paid,0) AS deposit_paid FROM wa_admissions r LEFT JOIN (SELECT request_id,SUM(fee_paid) fee_paid,SUM(deposit_paid) deposit_paid FROM wa_admission_receipts WHERE status='Verified' GROUP BY request_id) p ON p.request_id COLLATE utf8mb4_unicode_ci = r.request_id COLLATE utf8mb4_unicode_ci WHERE r.branch_id=? ORDER BY r.created_at DESC LIMIT 500`,[branch]);
  for(const r of requests){delete r.form_token;const [receipts]=await pool.execute('SELECT receipt_id,status,fee_paid,deposit_paid,utr,payment_date,reason,created_at,mime FROM wa_admission_receipts WHERE request_id=? ORDER BY created_at',[r.request_id]);r.receipts=receipts}
  const [messages]=await pool.execute(`SELECT o.event_id,o.event_key,o.reference_id,COALESCE(w.message_status,o.status) AS status,o.error_text,o.updated_at FROM wa_admission_outbox o JOIN wa_admissions r ON r.request_id COLLATE utf8mb4_unicode_ci = o.reference_id COLLATE utf8mb4_unicode_ci LEFT JOIN whatsapp_message_logs w ON w.provider_message_id COLLATE utf8mb4_unicode_ci = o.provider_message_id COLLATE utf8mb4_unicode_ci WHERE r.branch_id=? ORDER BY o.created_at DESC LIMIT 200`,[branch]);
  return {success:true,requests,messages,seats:await getAvailableSeats(branch)};
}
function admissionTerms(data,baseMonthly,baseDeposit,date){
 const originalFee=monthlyBillAmount(date.slice(0,7),baseMonthly,date),originalDeposit=baseDeposit;
 const mode=data.arrangement|| (data.withoutPayment===true?'later':'partial');
 if(!['full','later','partial'].includes(mode))throw new Error('Select a payment arrangement.');
 const monthly=data.recurringMonthly==null?baseMonthly:Number(data.recurringMonthly);
 if(!validMoney(data.recurringMonthly??monthly)||monthly>baseMonthly)throw new Error('Invalid recurring monthly fee.');
 const maxFee=Math.min(originalFee,monthlyBillAmount(date.slice(0,7),monthly,date));
 const feeDue=data.approvedFee==null?maxFee:Number(data.approvedFee),depositDue=data.approvedDeposit==null?baseDeposit:Number(data.approvedDeposit);
 if(!validMoney(data.approvedFee??feeDue)||feeDue>maxFee)throw new Error('Approved first-month fee exceeds the allowed fee.');
 if(!validMoney(data.approvedDeposit??depositDue)||depositDue>baseDeposit)throw new Error('Approved deposit exceeds the standard deposit.');
 const f=mode==='later'?0:mode==='full'?feeDue:Number(data.fee),d=mode==='later'?0:mode==='full'?depositDue:Number(data.deposit);
 if(!validMoney(mode==='partial'?data.fee:f)||f>feeDue)throw new Error('Invalid membership fee collection target.');
 if(!validMoney(mode==='partial'?data.deposit:d)||d>depositDue)throw new Error('Invalid deposit collection target.');
 if(mode==='partial'&&f+d<=0)throw new Error('Enter a positive partial payment or select Pay Later.');
 return {originalFee,originalDeposit,monthly,feeDue,depositDue,f,d,mode,waive:mode==='later'||f+d===0};
}
async function admissionApprove(data){await ensureAdmissionTables();const c=await pool.getConnection();let id;try{await c.beginTransaction();const [[r]]=await c.execute('SELECT * FROM wa_admissions WHERE request_id=? FOR UPDATE',[data.id]);if(!r||!['New Request','On Hold','Hold Expired'].includes(r.status))throw new Error('Request is not awaiting approval');
  const seat=Number(data.seat),date=parseDate(data.joiningDate);
  if(!Number.isInteger(seat)||seat<1)throw new Error('Select an available seat.');
  if(!date)throw new Error('Enter a valid joining date.');
  const branch=await getBranch(c,r.branch_id);if(!branch)throw new Error('Branch not found.');
  const terms=admissionTerms(data,Number(branch.monthlyFee),Number(branch.refundableDeposit),date);
  const {feeDue,depositDue,monthly,f,d,waive,mode,originalFee,originalDeposit}=terms;
  if((feeDue<originalFee||depositDue<originalDeposit||monthly<Number(branch.monthlyFee)||mode!=='full')&&!cleanText(data.remarks,1500).trim())throw new Error('Enter the approval reason for discount or payment arrangement.');
  const [[s]]=await c.execute('SELECT status FROM seats WHERE branch_id=? AND seat_number=? FOR UPDATE',[r.branch_id,seat]);if(!s||s.status.toLowerCase()!=='available')throw new Error('Seat is no longer available');
  const hours=Number(data.holdHours||24);if(!Number.isInteger(hours)||hours<1||hours>168)throw new Error('Hold must be 1–168 hours');
  await c.execute("UPDATE seats SET status='Reserved',remarks=? WHERE branch_id=? AND seat_number=?",[`WA HOLD ${r.request_id}`,r.branch_id,seat]);
  const token=waive?admissionToken():null,status=waive?'Form Sent':'Awaiting Payment';
  await c.execute(`UPDATE wa_admissions SET status=?,held_seat=?,hold_until=IF(?,NULL,DATE_ADD(UTC_TIMESTAMP(),INTERVAL ? HOUR)),joining_date=?,fee_due=?,deposit_due=?,monthly_fee=?,fee_collect=?,deposit_collect=?,remarks=?,form_token=?,form_expires=IF(?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 DAY),NULL) WHERE request_id=?`,[status,seat,waive,hours,date,feeDue,depositDue,monthly,f,d,cleanText(data.remarks,1500),token,waive,r.request_id]);
  id=`${r.request_id}:approval:${admissionToken().slice(0,12)}`;const url=simpleRegistrationUrl(r,seat,date);
  await admissionQueue(c,id,r,'admission_approved',waive?`Your ${mode==='later'?'Pay Later':'zero-payment'} request is approved. Seat ${seat} is temporarily held. Complete registration: ${url}. Approved fee due ₹${feeDue}; deposit due ₹${depositDue}. Final admission subject to review.`:`Registration request approved. Seat ${seat} temporarily held for ${hours} hours. First-month fee ₹${admissionMoney(f)} and deposit ₹${admissionMoney(d)} (total ₹${admissionMoney(f+d)}). Choose UPI or Cash. Reply PAY to choose payment mode. We will verify payment and send the registration form.`);
  await admissionAudit(c,r,'Approved',`Seat ${seat}; original fee ${originalFee}; approved fee ${feeDue}; original deposit ${originalDeposit}; approved deposit ${depositDue}; recurring monthly fee ${monthly}; collect fee ${f}; collect deposit ${d}; arrangement ${mode}; reason ${cleanText(data.remarks,500)}`);await c.commit();}catch(e){await c.rollback();throw e}finally{c.release()}return {success:true,delivery:await admissionDispatch(id).catch(e=>({success:false,status:'Pending dispatch',error:e.message}))};
}
async function admissionDecision(data){await ensureAdmissionTables();const c=await pool.getConnection();let event;try{await c.beginTransaction();const [[r]]=await c.execute('SELECT * FROM wa_admissions WHERE request_id=? FOR UPDATE',[data.id]);if(!r||!['New Request','On Hold','Hold Expired','Awaiting Payment','Receipt Review'].includes(r.status))throw new Error('Request cannot be closed at this stage');const [[p]]=await c.execute("SELECT COUNT(*) n FROM wa_admission_receipts WHERE request_id=? AND status IN ('Received','Verified')",[r.request_id]);if(p.n)throw new Error('Review receipts or resolve received money before closing this request');
  const status=data.action==='hold'?'On Hold':data.action==='reject'?'Rejected':null;if(!status||!String(data.reason||'').trim())throw new Error('Decision and reason required');
  if(r.held_seat)await c.execute("UPDATE seats SET status='Available',remarks=NULL WHERE branch_id=? AND seat_number=? AND status='Reserved' AND remarks=?",[r.branch_id,r.held_seat,`WA HOLD ${r.request_id}`]);
  await c.execute('UPDATE wa_admissions SET status=?,remarks=?,held_seat=NULL,hold_until=NULL,active_phone=IF(?=\'Rejected\',NULL,active_phone) WHERE request_id=?',[status,cleanText(data.reason,1000),status,r.request_id]);await admissionAudit(c,r,status,data.reason);event=`${r.request_id}:${admissionToken().slice(0,12)}`;await admissionQueue(c,event,r,'admission_decision',`Your registration request is ${status.toLowerCase()}. ${cleanText(data.reason,500)}`);await c.commit();}catch(e){await c.rollback();throw e}finally{c.release()}return {success:true,delivery:await admissionDispatch(event).catch(e=>({success:false,status:'Pending dispatch',error:e.message}))};
}
async function admissionReceiveReceipt(phone,name,message){const [[r]]=await pool.execute("SELECT * FROM wa_admissions WHERE active_phone=? AND status IN ('Awaiting Payment','Receipt Review','Hold Expired')",[phone]);if(!r)return false;
  try{const file=await admissionMedia(message.mediaId);const c=await pool.getConnection();try{await c.beginTransaction();const [[current]]=await c.execute('SELECT * FROM wa_admissions WHERE request_id=? FOR UPDATE',[r.request_id]);if(!['Awaiting Payment','Receipt Review','Hold Expired'].includes(current.status))throw new Error('Request is no longer awaiting payment');
  await c.execute('INSERT INTO wa_admission_receipts(receipt_id,request_id,message_id,mime,encrypted_file) VALUES (?,?,?,?,?)',[createBusinessId('WRP',r.branch_id),r.request_id,message.id,file.mime,file.encrypted]);await c.execute("UPDATE wa_admissions SET status='Receipt Review',hold_until=NULL WHERE request_id=?",[r.request_id]);await c.commit()}catch(e){await c.rollback();throw e}finally{c.release()}
  await sendWhatsAppSessionMessage(phone,name,'receipt_received',`Payment receipt received for ${r.request_id}. Our accounts team will verify the bank transaction before sending your registration form.`);}catch(e){if(e.code!=='ER_DUP_ENTRY')await sendWhatsAppSessionMessage(phone,name,'receipt_upload_error','We could not accept that receipt. Please send a clear JPG, PNG, WEBP or PDF under 5 MB, or contact the branch.');}return true;
}
// An accounts reviewer can confirm or change a provisional seat before the form is issued.
async function a151ConfirmReviewSeat(c,r,value){
  const seat=Number(value||r.held_seat);if(!Number.isSafeInteger(seat)||seat<1)throw new Error('Select an available seat for this admission.');
  const tag=`WA HOLD ${r.request_id}`;
  const [[next]]=await c.execute('SELECT status,remarks FROM seats WHERE branch_id=? AND seat_number=? FOR UPDATE',[r.branch_id,seat]);
  if(!next||!(String(next.status).toLowerCase()==='available'||String(next.status).toLowerCase()==='reserved'&&next.remarks===tag&&Number(r.held_seat)===seat))throw new Error('Selected seat is no longer available. Refresh the request.');
  if(Number(r.held_seat)!==seat&&r.held_seat){await c.execute("UPDATE seats SET status='Available',remarks=NULL WHERE branch_id=? AND seat_number=? AND status='Reserved' AND remarks=?",[r.branch_id,r.held_seat,tag]);}
  await c.execute("UPDATE seats SET status='Reserved',remarks=? WHERE branch_id=? AND seat_number=?",[tag,r.branch_id,seat]);
  await c.execute('UPDATE wa_admissions SET held_seat=?,hold_until=NULL WHERE request_id=?',[seat,r.request_id]);
  if(Number(r.held_seat)!==seat)await admissionAudit(c,r,'Review Seat Confirmed',`Seat ${r.held_seat||'none'} -> ${seat}`);r.held_seat=seat;
}
async function admissionReviewReceipt(data){await ensureAdmissionTables();const c=await pool.getConnection();let event;try{await c.beginTransaction();const [[r]]=await c.execute('SELECT * FROM wa_admissions WHERE request_id=? FOR UPDATE',[data.id]);if(!r||!['Receipt Review','Awaiting Payment'].includes(r.status))throw new Error('Request is not awaiting receipt review');const [[p]]=await c.execute('SELECT * FROM wa_admission_receipts WHERE receipt_id=? AND request_id=? FOR UPDATE',[data.receiptId,r.request_id]);if(!p||p.status!=='Received')throw new Error('Receipt already reviewed');event=`${p.receipt_id}:review`;
  if(data.reject===true){const reason=cleanText(data.reason,500);if(!reason)throw new Error('Rejection reason required');await c.execute("UPDATE wa_admission_receipts SET status='Rejected',reason=?,reviewed_at=UTC_TIMESTAMP() WHERE receipt_id=?",[reason,p.receipt_id]);const [[n]]=await c.execute("SELECT COUNT(*) n FROM wa_admission_receipts WHERE request_id=? AND status='Received'",[r.request_id]);const [[verified]]=await c.execute("SELECT COUNT(*) n FROM wa_admission_receipts WHERE request_id=? AND status='Verified'",[r.request_id]);await c.execute('UPDATE wa_admissions SET status=?,hold_until=IF(? AND held_seat IS NOT NULL,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 24 HOUR),NULL) WHERE request_id=?',[n.n?'Receipt Review':'Awaiting Payment',!n.n&&!verified.n,r.request_id]);await admissionQueue(c,event,r,'receipt_rejected',p.mime==='cash'?`Cash request not approved: ${reason}. Reply PAY to select payment mode again, or contact 7871617116.`:`Payment receipt needs correction: ${reason}. Please send a replacement screenshot.`);}
  else{const f=Number(data.fee),d=Number(data.deposit),date=parseDate(data.paymentDate),utr=p.mime==='cash'?`CASH-${p.receipt_id}`:cleanText(data.utr,160).replace(/\s+/g,'').toUpperCase();if(data.verified!==true||!validMoney(data.fee)||!validMoney(data.deposit)||f+d<=0||!date||date>dateKeyInZone()||!utr)throw new Error('Bank verification, payment date, amounts and UTR required');
    const [[sums]]=await c.execute("SELECT COALESCE(SUM(fee_paid),0) f,COALESCE(SUM(deposit_paid),0) d,COUNT(*) n,COALESCE(SUM(fee_paid>0),0) fee_parts FROM wa_admission_receipts WHERE request_id=? AND status='Verified'",[r.request_id]);if(sums.n>=3||f+sums.f>r.fee_due+0.001||d+sums.d>r.deposit_due+0.001)throw new Error('Maximum three receipts and no allocation above actual dues');if(f>0&&sums.fee_parts>=2&&f+sums.f+0.001<r.fee_due)throw new Error('The third fee instalment must clear the full first-month fee.');
    const [[legacy]]=await c.execute('SELECT COUNT(*) n FROM payments WHERE UPPER(REPLACE(reference_number,\' \',\'\'))=?',[utr]);if(legacy.n)throw new Error('UTR already exists in the payment ledger');if(p.mime!=='cash'){const [[duplicate]]=await c.execute('SELECT COUNT(*) n FROM wa_payment_utrs WHERE utr=?',[utr]);if(duplicate.n)throw new Error('UTR already recorded in WhatsApp payment queue');await c.execute('INSERT INTO wa_payment_utrs(utr,request_id) VALUES (?,?)',[utr,p.receipt_id]);}
    await a151ConfirmReviewSeat(c,r,data.seat);
    await c.execute("UPDATE wa_admission_receipts SET status='Verified',fee_paid=?,deposit_paid=?,utr=?,payment_date=?,reviewed_at=UTC_TIMESTAMP() WHERE receipt_id=?",[f,d,utr,date,p.receipt_id]);const complete=f+sums.f+0.001>=r.fee_collect&&d+sums.d+0.001>=r.deposit_collect;
    const [[pending]]=await c.execute("SELECT COUNT(*) n FROM wa_admission_receipts WHERE request_id=? AND status='Received'",[r.request_id]);
    if(complete&&!pending.n){if(!r.held_seat)throw new Error('Seat hold expired. Reassign an available seat in the request before verifying payment.');const token=admissionToken();await c.execute("UPDATE wa_admissions SET status='Form Sent',form_token=?,form_expires=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 DAY),hold_until=NULL WHERE request_id=?",[token,r.request_id]);await admissionQueue(c,event,r,'payment_verified',`Payment verified. Fee received ₹${admissionMoney(f+sums.f)}; deposit received ₹${admissionMoney(d+sums.d)}. Balance fee ₹${admissionMoney(r.fee_due-f-sums.f)}, deposit ₹${admissionMoney(r.deposit_due-d-sums.d)}. ${simpleRegistrationMessage(r)}`);}
    else {await c.execute('UPDATE wa_admissions SET status=? WHERE request_id=?',[pending.n?'Receipt Review':'Awaiting Payment',r.request_id]);await admissionQueue(c,event,r,'payment_part_verified',`Payment verified: ₹${admissionMoney(f+d)}. Approved amount remaining: ₹${admissionMoney(Math.max(0,r.fee_collect-f-sums.f)+Math.max(0,r.deposit_collect-d-sums.d))}. Our team will send your form after the remaining receipts are verified.`);}
  }await admissionAudit(c,r,data.reject?'Receipt Rejected':'Receipt Verified',p.receipt_id);await c.commit();}catch(e){await c.rollback();throw e}finally{c.release()}return {success:true,delivery:await admissionDispatch(event).catch(e=>({success:false,status:'Pending dispatch',error:e.message}))};
}
async function admissionRehold(data){await ensureAdmissionTables();const c=await pool.getConnection();try{await c.beginTransaction();const [[r]]=await c.execute('SELECT * FROM wa_admissions WHERE request_id=? FOR UPDATE',[data.id]);if(!r||r.held_seat||!['Receipt Review','Awaiting Payment'].includes(r.status))throw new Error('Request does not need a replacement hold');const seat=Number(data.seat);const [[s]]=await c.execute('SELECT status FROM seats WHERE branch_id=? AND seat_number=? FOR UPDATE',[r.branch_id,seat]);if(!s||s.status.toLowerCase()!=='available')throw new Error('Seat unavailable');await c.execute("UPDATE seats SET status='Reserved',remarks=? WHERE branch_id=? AND seat_number=?",[`WA HOLD ${r.request_id}`,r.branch_id,seat]);await c.execute('UPDATE wa_admissions SET held_seat=?,hold_until=NULL WHERE request_id=?',[seat,r.request_id]);await admissionAudit(c,r,'Seat Reheld',String(seat));await c.commit();return {success:true}}catch(e){await c.rollback();throw e}finally{c.release()}}
async function admissionFormContext(token,c=pool,lock=false){await ensureAdmissionTables();if(!/^[a-f0-9]{64}$/.test(String(token)))throw new Error('Invalid registration link');const [[r]]=await c.execute(`SELECT * FROM wa_admissions WHERE form_token=? AND form_expires>UTC_TIMESTAMP() AND status='Form Sent' ${lock?'FOR UPDATE':''}`,[token]);if(!r)throw new Error('Registration link has expired or already been used. Contact your branch.');const [[p]]=await c.execute("SELECT COALESCE(SUM(fee_paid),0) feePaid,COALESCE(SUM(deposit_paid),0) depositPaid FROM wa_admission_receipts WHERE request_id=? AND status='Verified'",[r.request_id]);return {r,p};}
async function admissionPublicContext(token){const {r,p}=await admissionFormContext(token);return {success:true,branchId:r.branch_id,mobile:r.phone.slice(-10),joiningDate:dateValueKey(r.joining_date),preferences:r.preferences,heldSeat:r.held_seat,feeDue:r.fee_due,depositDue:r.deposit_due,...p};}
async function admissionDocumentSetup(c,r,memberId,studentName,feeBalance=0,depositBalance=0){const token=admissionToken();await c.execute('INSERT INTO wa_document_profiles(member_id,phone,branch_id,token,token_expires) VALUES (?,?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 90 DAY))',[memberId,r.phone,r.branch_id,token]);for(const kind of ['photo','id'])await c.execute('INSERT INTO wa_student_documents(member_id,kind) VALUES (?,?)',[memberId,kind]);await admissionQueue(c,`${memberId}:documents`,{...r,display_name:studentName},'document_request',`Admission confirmed. Student ID ${memberId}; seat ${r.held_seat}; joining ${dateValueKey(r.joining_date)}. Fee outstanding ₹${wpMoney(feeBalance)}; deposit outstanding ₹${wpMoney(depositBalance)}. Reply PAY for UPI/Cash fee payment or DEPOSIT for deposit payment. Please upload a recent photograph and masked Aadhaar or alternative identity proof at ${PUBLIC_FORM_BASE}/documents.html#token=${token}. You may also reply PHOTO to upload your photograph here. Daily reminders continue for missing documents; reply STOP to opt out.`,memberId);}
async function admissionDocContext(token){await ensureAdmissionTables();if(!/^[a-f0-9]{64}$/.test(String(token)))throw new Error('Invalid document link');const [[p]]=await pool.execute(`SELECT p.*,m.student_name,m.membership_status FROM wa_document_profiles p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci WHERE p.token=? AND p.token_expires>UTC_TIMESTAMP()`,[token]);if(!p||['Terminated','Left'].includes(p.membership_status))throw new Error('Document link expired or inactive. Contact your branch.');return p;}
async function admissionPublicDocs(token){const p=await admissionDocContext(token);const [docs]=await pool.execute('SELECT kind,status,reason FROM wa_student_documents WHERE member_id=?',[p.member_id]);return {success:true,memberId:p.member_id,docs};}
async function admissionSaveDoc(p,kind,file,messageId=null){if(!['photo','id'].includes(kind)||kind==='photo'&&!file.mime.startsWith('image/'))throw new Error('Invalid document type');const [r]=await pool.execute(`UPDATE wa_student_documents SET mime=?,encrypted_file=?,status='Received',reason=NULL,message_id=?,received_at=UTC_TIMESTAMP(),reviewed_at=NULL,consent_at=UTC_TIMESTAMP(),consent_source=? WHERE member_id=? AND kind=? AND status IN ('Pending','Rejected')`,[file.mime,file.encrypted,messageId,messageId?'WhatsApp photo upload':'Secure upload consent',p.member_id,kind]);if(!r.affectedRows)throw new Error('Document already received or verified');return {success:true};}
async function admissionUploadDoc(data){const p=await admissionDocContext(data.token);if(data.consent!==true)throw new Error('Document consent required');const file=decodeDataUrl(data.file,['image/jpeg','image/png','image/webp','application/pdf'],5*1024*1024,'Document');if(!file||!validMedia(file.buffer,file.mimeType))throw new Error('Invalid file');const result=await admissionSaveDoc(p,data.kind,{mime:file.mimeType,encrypted:admissionFileEncrypt(file.buffer)});return result;}
async function admissionDocInbound(phone,name,message,incoming){const [profiles]=await pool.execute(`SELECT p.*,m.student_name FROM wa_document_profiles p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci WHERE p.phone=? AND m.membership_status NOT IN ('Terminated','Left') AND EXISTS (SELECT 1 FROM wa_student_documents d WHERE d.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci AND d.status IN ('Pending','Rejected'))`,[phone]);if(profiles.length!==1)return false;const p=profiles[0];p.token=await admissionFreshDocToken(p);if(['PHOTO','UPLOAD PHOTO','ID PROOF','DOCUMENTS'].includes(incoming)){if(incoming==='PHOTO'||incoming==='UPLOAD PHOTO'){await saveWhatsAppSession(phone,name,p.branch_id,'Awaiting Student Photo');await sendWhatsAppSessionMessage(phone,name,'student_photo_prompt','Please send your recent passport-size photograph (JPG, PNG or WEBP under 5 MB).');}else await sendWhatsAppSessionMessage(phone,name,'student_id_prompt',`Secure document upload: ${PUBLIC_FORM_BASE}/documents.html#token=${p.token}. Please use masked Aadhaar or alternative ID.`);return true;}
  if(message.mediaId){const [[s]]=await pool.execute("SELECT conversation_state FROM whatsapp_sessions WHERE phone_e164=? AND expires_at>UTC_TIMESTAMP()",[phone]);if(s?.conversation_state!=='Awaiting Student Photo')return false;try{const file=await admissionMedia(message.mediaId);await admissionSaveDoc(p,'photo',file,message.id);await saveWhatsAppSession(phone,name,p.branch_id,'Idle');await sendWhatsAppSessionMessage(phone,name,'photo_received','Photograph received. Our team will verify it. Thank you.');}catch(e){await sendWhatsAppSessionMessage(phone,name,'photo_error','Unable to accept photograph. Please use the secure document upload link or contact the branch.');}return true;}return false;}
async function admissionDocs(branch){await ensureAdmissionTables();const settings=await admissionReminderSettings();const [rows]=await pool.execute(`SELECT p.member_id,p.paused,p.created_at,m.student_name,m.mobile_number,m.seat_number,m.membership_status,d.kind,d.status,d.reason,d.received_at,d.reviewed_at,w.consent_status FROM wa_document_profiles p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci JOIN wa_student_documents d ON d.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci LEFT JOIN whatsapp_contacts w ON w.phone_e164 COLLATE utf8mb4_unicode_ci = p.phone COLLATE utf8mb4_unicode_ci WHERE m.branch_id=? ORDER BY p.created_at DESC,d.kind`,[branch]);const [messages]=await pool.execute(`SELECT o.event_id,o.event_key,o.reference_id,COALESCE(w.message_status,o.status) AS status,o.error_text,o.updated_at FROM wa_admission_outbox o JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci = o.reference_id COLLATE utf8mb4_unicode_ci LEFT JOIN whatsapp_message_logs w ON w.provider_message_id COLLATE utf8mb4_unicode_ci = o.provider_message_id COLLATE utf8mb4_unicode_ci WHERE m.branch_id=? ORDER BY o.created_at DESC LIMIT 200`,[branch]);return {success:true,rows:rows.map(x=>({...x,pendingDays:Math.max(0,Math.floor((Date.now()-new Date(x.created_at).getTime())/86400000)),escalated:['Pending','Rejected'].includes(x.status)&&Date.now()-new Date(x.created_at).getTime()>=settings.escalationDays*86400000})),messages,settings};}
async function admissionReviewDoc(data){await ensureAdmissionTables();const c=await pool.getConnection();let event;try{await c.beginTransaction();const [[p]]=await c.execute('SELECT p.*,m.student_name FROM wa_document_profiles p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci WHERE p.member_id=? FOR UPDATE',[data.memberId]);if(!p||!['photo','id'].includes(data.kind))throw new Error('Invalid student/document');const [[d]]=await c.execute('SELECT * FROM wa_student_documents WHERE member_id=? AND kind=? FOR UPDATE',[p.member_id,data.kind]);if(!d||d.status!=='Received')throw new Error('Document is not awaiting review');const reason=cleanText(data.reason,500);if(data.reject&&!reason)throw new Error('Rejection reason required');const status=data.reject?'Rejected':'Verified';await c.execute('UPDATE wa_student_documents SET status=?,reason=?,reviewed_at=UTC_TIMESTAMP(),encrypted_file=IF(?,NULL,encrypted_file) WHERE member_id=? AND kind=?',[status,reason||null,Boolean(data.reject),p.member_id,data.kind]);
  const [[remaining]]=await c.execute("SELECT COUNT(*) n FROM wa_student_documents WHERE member_id=? AND status NOT IN ('Verified','Exempt')",[p.member_id]);event=`${p.member_id}:doc:${admissionToken().slice(0,12)}`;if(data.reject||!remaining.n)await admissionQueue(c,event,{...p,display_name:p.student_name},data.reject?'document_rejected':'documentation_completed',data.reject?`Your ${data.kind==='photo'?'photograph':'identity proof'} requires replacement: ${reason}. Upload at ${PUBLIC_FORM_BASE}/documents.html#token=${p.token}`:'Thank you. Your student documentation is complete.',p.member_id);else event=null;await c.execute(`INSERT INTO audit_logs(log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,?,'Student Documents',?,?,'Staff')`,[createBusinessId('LOG',p.branch_id),p.branch_id,status,p.member_id,data.kind]);await c.commit();}catch(e){await c.rollback();throw e}finally{c.release()}return {success:true,delivery:event?await admissionDispatch(event):null};}
async function admissionDocumentAction(data){await ensureAdmissionTables();const [[p]]=await pool.execute('SELECT p.*,m.student_name FROM wa_document_profiles p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci WHERE p.member_id=?',[data.memberId]);if(!p)throw new Error('Student not found');if(data.action==='pause'||data.action==='resume'){await pool.execute('UPDATE wa_document_profiles SET paused=? WHERE member_id=?',[data.action==='pause',p.member_id]);return {success:true}}if(data.action==='exempt'){if(!['photo','id'].includes(data.kind)||!String(data.reason||'').trim())throw new Error('Reason required');await pool.execute("UPDATE wa_student_documents SET status='Exempt',reason=?,encrypted_file=NULL,reviewed_at=UTC_TIMESTAMP() WHERE member_id=? AND kind=? AND status IN ('Pending','Rejected')",[cleanText(data.reason,500),p.member_id,data.kind]);return {success:true}}if(data.action==='resend'){const token=admissionToken(),event=`${p.member_id}:doclink:${token.slice(0,12)}`;await pool.execute('UPDATE wa_document_profiles SET token=?,token_expires=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 90 DAY) WHERE member_id=?',[token,p.member_id]);await admissionQueue(pool,event,{...p,display_name:p.student_name},'document_link',`Upload your pending documents: ${PUBLIC_FORM_BASE}/documents.html#token=${token}`,p.member_id);return {success:true,delivery:await admissionDispatch(event)}}throw new Error('Invalid action')}
async function admissionReadFile(data){await ensureAdmissionTables();let row;if(data.receiptId){[[row]]=await pool.execute('SELECT mime,encrypted_file FROM wa_admission_receipts WHERE receipt_id=?',[data.receiptId])}else{[[row]]=await pool.execute('SELECT mime,encrypted_file FROM wa_student_documents WHERE member_id=? AND kind=?',[data.memberId,data.kind])}if(!row?.encrypted_file)throw new Error('File not available');return {success:true,mime:row.mime,base64:admissionFileDecrypt(row.encrypted_file).toString('base64')};}
async function admissionExpireHolds(){const [rows]=await pool.execute("SELECT request_id FROM wa_admissions WHERE status='Awaiting Payment' AND hold_until<UTC_TIMESTAMP()");for(const row of rows){const c=await pool.getConnection();try{await c.beginTransaction();const [[r]]=await c.execute("SELECT * FROM wa_admissions WHERE request_id=? AND status='Awaiting Payment' AND hold_until<UTC_TIMESTAMP() FOR UPDATE",[row.request_id]);if(r){await c.execute("UPDATE seats SET status='Available',remarks=NULL WHERE branch_id=? AND seat_number=? AND status='Reserved' AND remarks=?",[r.branch_id,r.held_seat,`WA HOLD ${r.request_id}`]);await c.execute("UPDATE wa_admissions SET status='Hold Expired',held_seat=NULL,hold_until=NULL WHERE request_id=?",[r.request_id]);await admissionQueue(c,`${r.request_id}:expired:${admissionToken().slice(0,12)}`,r,'hold_expired','Your temporary seat hold has expired. Please contact our branch before paying.');}await c.commit()}catch(e){await c.rollback();console.error('Hold expiry:',e.message)}finally{c.release()}}}
let admissionTickRunning=false;
async function admissionTick(){if(admissionTickRunning||restoreInProgress)return;admissionTickRunning=true;try{await ensureAdmissionTables();await admissionExpireHolds();const now=new Date();const day=dateKeyInZone(now),hour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:TZ,hour:'2-digit',hourCycle:'h23'}).format(now));const settings=await admissionReminderSettings();if(settings.enabled&&hour>=settings.hour&&hour<=19){const [profiles]=await pool.query(`SELECT p.*,m.student_name,GROUP_CONCAT(d.kind ORDER BY d.kind) pending FROM wa_document_profiles p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci JOIN whatsapp_contacts w ON w.phone_e164 COLLATE utf8mb4_unicode_ci = p.phone COLLATE utf8mb4_unicode_ci JOIN wa_student_documents d ON d.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci WHERE p.paused=0 AND m.membership_status IN ('Active','Expired') AND w.consent_status='Opted In' AND d.status IN ('Pending','Rejected') GROUP BY p.member_id,m.student_name`);for(const p of profiles){if(dateKeyInZone(new Date(p.created_at))>=day)continue;const token=await admissionFreshDocToken(p);await admissionQueue(pool,`${p.member_id}:reminder:${day}`,{...p,display_name:p.student_name},'document_reminder',`Pending documentation: ${p.pending.split(',').map(x=>x==='photo'?'photograph':'identity proof').join(' and ')}. Please upload at ${PUBLIC_FORM_BASE}/documents.html#token=${token}. Reply STOP to stop reminders.`,p.member_id);}}
  const [events]=await pool.query("SELECT event_id,event_key,reference_id FROM wa_admission_outbox WHERE status='Pending' ORDER BY created_at LIMIT 30");for(const e of events){if(e.event_key==='document_reminder'){if(!settings.enabled){await pool.execute("UPDATE wa_admission_outbox SET status='Cancelled' WHERE event_id=? AND status='Pending'",[e.event_id]);continue;}const [[p]]=await pool.execute(`SELECT COUNT(*) n FROM wa_document_profiles p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci JOIN wa_student_documents d ON d.member_id COLLATE utf8mb4_unicode_ci = p.member_id COLLATE utf8mb4_unicode_ci WHERE p.member_id=? AND p.paused=0 AND m.membership_status IN ('Active','Expired') AND d.status IN ('Pending','Rejected')`,[e.reference_id]);if(!p.n){await pool.execute("UPDATE wa_admission_outbox SET status='Cancelled' WHERE event_id=? AND status='Pending'",[e.event_id]);continue}}await admissionDispatch(e.event_id)}
}catch(e){waLog('ADMISSION_SCHEDULER_FAILED',{error:waError(e)})}finally{admissionTickRunning=false}}
async function admissionFinalize(c,r,a,data,seat,joining,expiry,feeDue){
  if(r.status!=='Application Submitted'||r.held_seat!==seat||dateValueKey(r.joining_date)!==joining)throw new Error('Use the approved seat and joining date from the WhatsApp request.');
  const [parts]=await c.execute("SELECT receipt_id,fee_paid,deposit_paid,utr,payment_date,mime FROM wa_admission_receipts WHERE request_id=? AND status='Verified' ORDER BY payment_date,created_at",[r.request_id]);
  const paidFee=parts.reduce((s,p)=>s+Number(p.fee_paid),0),paidDeposit=parts.reduce((s,p)=>s+Number(p.deposit_paid),0);
  if(paidFee>feeDue+0.001||paidDeposit>Number(a.deposit_amount)+0.001)throw new Error('Verified payment exceeds the approved dues; reconcile before admission.');
  const memberId=await nextId(c,'members','member_id','MEM',a.branch_id),date=parts.length?dateValueKey(parts.at(-1).payment_date):null;
  const depStatus=paidDeposit?'Held':'Not Received';let lastReceipt='';
  await c.execute(`INSERT INTO members (member_id,application_id,branch_id,branch_name,student_name,mobile_number,alternate_mobile,guardian_name,address,course_exam,emergency_contact,seat_number,joining_date,expiry_date,monthly_fee,deposit_amount,deposit_status,membership_status,created_date,last_updated,father_name,gender,mail_id,aadhaar_number,qualification,referral_source,photo_url,photo_file_id,deposit_received_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'Active',UTC_TIMESTAMP(),UTC_TIMESTAMP(),?,?,?,?,?,?,?,?,?)`,[memberId,a.application_id,a.branch_id,a.branch_name,a.student_name,a.mobile_number,a.alternate_mobile,a.guardian_name,a.address,a.course_exam,a.emergency_contact,seat,joining,expiry,a.monthly_fee,paidDeposit,depStatus,a.father_name,a.gender,a.mail_id,null,a.qualification,a.referral_source,a.photo_url,a.photo_file_id,paidDeposit?date:null]);
  let depId='',depBalance=0;
  for(const p of parts){const [[existing]]=await c.execute("SELECT COUNT(*) n FROM payments WHERE UPPER(REPLACE(reference_number,' ',''))=?",[p.utr]);if(existing.n)throw new Error('Verified UTR already appears in the ledger. Reconcile before final approval.');const f=Number(p.fee_paid),d=Number(p.deposit_paid),payDate=dateValueKey(p.payment_date);lastReceipt=await nextId(c,'payments','receipt_number','RCP',a.branch_id);await c.execute(`INSERT INTO payments (receipt_number,payment_date,branch_id,branch_name,member_id,student_name,seat_number,payment_type,period_from,period_to,monthly_fee,deposit,other_amount,total_amount,payment_mode,reference_number,remarks,created_date,upload_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?, ?,UTC_TIMESTAMP(),'WhatsApp Registration')`,[lastReceipt,payDate,a.branch_id,a.branch_name,memberId,a.student_name,seat,f?'Subscription':'Deposit',f?joining:null,f?expiry:null,f,d,f+d,p.mime==='cash'?'Cash':'UPI',p.utr,`Verified WhatsApp receipt ${p.receipt_id}`]);
    if(d){if(!depId){depId=await nextId(c,'deposits','deposit_id','DEP',a.branch_id);await c.execute(`INSERT INTO deposits (deposit_id,branch_id,branch_name,member_id,student_name,seat_number,deposit_received,received_date,deposit_status,deduction_amount,refund_amount,remarks) VALUES (?,?,?,?,?,?,?,?,'Held',0,0,'WhatsApp initial deposit')`,[depId,a.branch_id,a.branch_name,memberId,a.student_name,seat,d,payDate]);}else await c.execute('UPDATE deposits SET deposit_received=deposit_received+? WHERE deposit_id=?',[d,depId]);
      const voucher=await nextId(c,'deposit_transactions','voucher_number','DVT',a.branch_id);await c.execute(`INSERT INTO deposit_transactions (voucher_number,transaction_date,branch_id,branch_name,member_id,student_name,seat_number,transaction_type,transaction_amount,payment_mode,reference_number,remarks,balance_before,balance_after,created_date,created_by) VALUES (?,?,?,?,?,?,?,'Deposit Received',?,?,?,'WhatsApp initial deposit',?,?,UTC_TIMESTAMP(),'Staff')`,[voucher,`${payDate} 12:00:00`,a.branch_id,a.branch_name,memberId,a.student_name,seat,d,p.mime==='cash'?'Cash':'UPI',p.utr,depBalance,depBalance+d]);depBalance+=d;
    }
    await admissionQueue(c,`${memberId}:receipt:${lastReceipt}`,{phone:r.phone,display_name:a.student_name},'member_payment_confirmed',`Verified admission payment received ₹${wpMoney(f+d)}. Receipt ${lastReceipt}: ${wpReceiptUrl(lastReceipt)}.`,memberId);
  }
  const status=paidFee>=feeDue-0.001&&paidDeposit>=Number(a.deposit_amount)-0.001?'Paid':paidFee+paidDeposit>0?'Partial':'Not Paid';
  await c.execute("UPDATE seats SET status='Occupied',member_id=?,student_name=?,mobile_number=?,joining_date=?,expiry_date=?,remarks=NULL WHERE branch_id=? AND seat_number=? AND status='Reserved' AND remarks=?",[memberId,a.student_name,a.mobile_number,joining,expiry,a.branch_id,seat,`WA HOLD ${r.request_id}`]);
  await c.execute("UPDATE registrations SET status='Approved',allocated_seat=?,payment_status=?,payment_mode=?,payment_reference=?,admin_remarks=?,approved_date=UTC_TIMESTAMP(),member_id=? WHERE application_id=?",[seat,status,parts.length?(parts.every(p=>p.mime==='cash')?'Cash':parts.every(p=>p.mime!=='cash')?'UPI':'Mixed'):null,parts.map(p=>p.utr).join(', ').slice(0,160)||null,cleanText(data.adminRemarks,1500),memberId,a.application_id]);
  await c.execute("UPDATE wa_admissions SET status='Completed',member_id=?,active_phone=NULL,hold_until=NULL,form_token=NULL WHERE request_id=?",[memberId,r.request_id]);
  await admissionAudit(c,r,'Admission Completed',`Member ${memberId}; seat ${seat}; fee collected ${paidFee}; deposit collected ${paidDeposit}`);
  await admissionDocumentSetup(c,r,memberId,a.student_name,Math.max(0,feeDue-paidFee),Math.max(0,Number(a.deposit_amount)-paidDeposit));
  return {success:true,memberId,seatNumber:seat,receiptNumber:lastReceipt,expiryDate:formatDateForWeb(expiry),chargeableDays:new Date(`${expiry}T00:00:00Z`).getUTCDate()-new Date(`${joining}T00:00:00Z`).getUTCDate()+1,subscriptionFee:paidFee,depositAmount:paidDeposit,totalPaid:paidFee+paidDeposit,feeDue,feeRemaining:Math.max(0,feeDue-paidFee),depositRemaining:Math.max(0,Number(a.deposit_amount)-paidDeposit)};
}
async function admissionResend(data){await ensureAdmissionTables();const c=await pool.getConnection();let id;try{await c.beginTransaction();const [[r]]=await c.execute('SELECT * FROM wa_admissions WHERE request_id=? FOR UPDATE',[data.id]);if(!r||!['Form Sent','Awaiting Payment','Receipt Review'].includes(r.status))throw new Error('Nothing to resend at this stage');id=`${r.request_id}:resend:${admissionToken().slice(0,12)}`;if(r.status==='Form Sent'){if(!r.held_seat)throw new Error('Reserve an available seat first');const token=admissionToken();await c.execute('UPDATE wa_admissions SET form_token=?,form_expires=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 DAY) WHERE request_id=?',[token,r.request_id]);await admissionQueue(c,id,r,'registration_form',simpleRegistrationMessage(r))}else {const [[p]]=await c.execute("SELECT COALESCE(SUM(fee_paid),0) f,COALESCE(SUM(deposit_paid),0) d FROM wa_admission_receipts WHERE request_id=? AND status='Verified'",[r.request_id]);if(!r.held_seat)throw new Error('Reserve an available seat first');await admissionQueue(c,id,r,'payment_followup',`Approved payment remaining: fee ₹${admissionMoney(Math.max(0,r.fee_collect-p.f))}, deposit ₹${admissionMoney(Math.max(0,r.deposit_collect-p.d))}. UPI ${ADMISSION_UPI}. Please send the payment receipt in this WhatsApp chat; if already paid, do not pay again.`)}await c.commit()}catch(e){await c.rollback();throw e}finally{c.release()}return {success:true,delivery:await admissionDispatch(id)}}


async function admissionAdjustTarget(data){
 await ensureAdmissionTables();const c=await pool.getConnection();let event;try{await c.beginTransaction();const [[r]]=await c.execute('SELECT * FROM wa_admissions WHERE request_id=? FOR UPDATE',[data.id]);if(!r||!['Receipt Review','Awaiting Payment'].includes(r.status))throw new Error('Request is not awaiting payment');
 const f=Number(data.fee),d=Number(data.deposit),reason=cleanText(data.reason,500);if(!validMoney(data.fee)||!validMoney(data.deposit)||f>r.fee_due||d>r.deposit_due||!reason||f+d<=0)throw new Error('Enter a valid collection target and reason.');
 const [[p]]=await c.execute("SELECT COALESCE(SUM(fee_paid),0) f,COALESCE(SUM(deposit_paid),0) d FROM wa_admission_receipts WHERE request_id=? AND status='Verified'",[r.request_id]);const [[pending]]=await c.execute("SELECT COUNT(*) n FROM wa_admission_receipts WHERE request_id=? AND status='Received'",[r.request_id]);
 const ready=!pending.n&&p.f+0.001>=f&&p.d+0.001>=d;if(ready&&!r.held_seat)throw new Error('Reserve an available seat first');const token=ready?admissionToken():null;
 await c.execute("UPDATE wa_admissions SET fee_collect=?,deposit_collect=?,remarks=?,status=?,form_token=?,form_expires=IF(?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 DAY),NULL),hold_until=IF(?,NULL,hold_until) WHERE request_id=?",[f,d,reason,ready?'Form Sent':pending.n?'Receipt Review':'Awaiting Payment',token,ready,ready,r.request_id]);
 event=`${r.request_id}:target:${admissionToken().slice(0,12)}`;await admissionQueue(c,event,r,ready?'payment_verified':'payment_target_updated',ready?`Payment verified. ${simpleRegistrationMessage(r)}. Outstanding fee ₹${admissionMoney(r.fee_due-p.f)} and deposit ₹${admissionMoney(r.deposit_due-p.d)} remain on account.`:`Your approved payment target has changed. Remaining amount to collect: fee ₹${admissionMoney(Math.max(0,f-p.f))}, deposit ₹${admissionMoney(Math.max(0,d-p.d))}. UPI ${ADMISSION_UPI}. Please send a screenshot after payment; if already paid, do not pay again.`);await admissionAudit(c,r,'Payment Target Updated',reason);await c.commit();}catch(e){await c.rollback();throw e}finally{c.release()}return {success:true,delivery:await admissionDispatch(event).catch(e=>({success:false,status:'Pending dispatch',error:e.message}))};
}
async function admissionFreshDocToken(profile){
 if(new Date(profile.token_expires).getTime()>Date.now()+86400000)return profile.token;
 const token=admissionToken();const [changed]=await pool.execute('UPDATE wa_document_profiles SET token=?,token_expires=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 90 DAY) WHERE member_id=? AND token=?',[token,profile.member_id,profile.token]);if(changed.affectedRows)return token;const [[updated]]=await pool.execute('SELECT token FROM wa_document_profiles WHERE member_id=?',[profile.member_id]);return updated.token;
}
async function admissionReminderSettings(){
 const [rows]=await pool.query("SELECT setting,value FROM app_settings WHERE setting IN ('WA Document Reminders Enabled','WA Document Reminder Hour','WA Document Escalation Days')");const values=Object.fromEntries(rows.map(x=>[x.setting,x.value]));const rawHour=Number(values['WA Document Reminder Hour']??process.env.STUDYHALL_DOCUMENT_REMINDER_HOUR??10);const rawDays=Number(values['WA Document Escalation Days']??7);
 return {enabled:String(values['WA Document Reminders Enabled']??process.env.STUDYHALL_DOCUMENT_REMINDERS??'true')!=='false',hour:Number.isInteger(rawHour)&&rawHour>=8&&rawHour<=18?rawHour:10,escalationDays:Number.isInteger(rawDays)&&rawDays>=1&&rawDays<=90?rawDays:7};
}
async function saveAdmissionReminderSettings(data){const hour=Number(data.hour),days=Number(data.escalationDays);if(typeof data.enabled!=='boolean'||!Number.isInteger(hour)||hour<8||hour>18||!Number.isInteger(days)||days<1||days>90)throw new Error('Reminder hour must be 8–18 IST and escalation 1–90 days');const c=await pool.getConnection();try{await c.beginTransaction();for(const [k,v] of [['WA Document Reminders Enabled',String(data.enabled)],['WA Document Reminder Hour',String(hour)],['WA Document Escalation Days',String(days)]])await c.execute('INSERT INTO app_settings(setting,value) VALUES (?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)',[k,v]);await c.commit()}catch(e){await c.rollback();throw e}finally{c.release()}return {success:true,settings:await admissionReminderSettings()}}


async function wpAdmissionOffer(r,contact){const [[a]]=await pool.execute("SELECT * FROM wa_admissions WHERE request_id=? AND status IN ('Awaiting Payment','Receipt Review')",[r.reference_id]);if(!a||!a.held_seat)return {success:false,status:'No active admission payment'};const [[consent]]=await pool.execute('SELECT consent_status FROM whatsapp_contacts WHERE phone_e164=?',[a.phone]);if(consent?.consent_status!=='Opted In')return {success:false,status:'No consent'};const [[v]]=await pool.execute("SELECT COALESCE(SUM(IF(status='Verified',fee_paid+deposit_paid,0)),0) paid,SUM(status='Received') waiting FROM wa_admission_receipts WHERE request_id=?",[a.request_id]);const amount=Math.max(0,Number(a.fee_collect)+Number(a.deposit_collect)-Number(v.paid));if(!amount||Number(v.waiting)>0)return {success:false,status:'Payment already verified or in review'};const text=`Approved seat ${a.held_seat}. Approved first-month fee ₹${wpMoney(a.fee_due)}; deposit ₹${wpMoney(a.deposit_due)}; monthly fee thereafter ₹${wpMoney(a.monthly_fee)}. Outstanding approved admission payment ₹${wpMoney(amount)}. Choose payment mode or reply PAY.`;if(contact.age!=null&&contact.age>=0&&contact.age<23*3600+55*60)return sendWhatsAppSessionMessage(a.phone,a.display_name,'admission_payment_offer',text,{type:'button',body:{text},action:{buttons:[{type:'reply',reply:{id:`WPA:UPI:${a.request_id}`,title:'Pay by UPI'}},{type:'reply',reply:{id:`WPA:CASH:${a.request_id}`,title:'Pay by Cash'}}]}});return sendWhatsAppNotification({phone:a.phone,name:a.display_name,eventKey:'admission_payment_offer',message:text,reference:a.request_id});}
async function wpAdmissionInbound(phone,name,message,normalized,interactiveId){if(!interactiveId.startsWith('WPA:')&&normalized!=='PAY')return false;const [[a]]=await pool.execute("SELECT * FROM wa_admissions WHERE active_phone=? AND status IN ('Awaiting Payment','Receipt Review')",[phone]);if(!a)return interactiveId.startsWith('WPA:');if(normalized==='PAY'&&!interactiveId){await wpAdmissionOffer({reference_id:a.request_id},{age:0});return true;}const [,mode,id]=interactiveId.split(':');if(id!==a.request_id||!['UPI','CASH'].includes(mode))return true;const [[contact]]=await pool.execute('SELECT consent_status FROM whatsapp_contacts WHERE phone_e164=?',[phone]);if(contact?.consent_status!=='Opted In')return true;const c=await pool.getConnection();let amount;try{await c.beginTransaction();const [[r]]=await c.execute("SELECT * FROM wa_admissions WHERE request_id=? AND phone=? FOR UPDATE",[id,phone]);if(!r||r.status!=='Awaiting Payment'||!r.held_seat)throw new Error('Admission payment already in review or closed.');const [[v]]=await c.execute("SELECT COALESCE(SUM(IF(status='Verified',fee_paid+deposit_paid,0)),0) paid,SUM(status='Received') waiting FROM wa_admission_receipts WHERE request_id=?",[id]);amount=Math.max(0,Number(r.fee_collect)+Number(r.deposit_collect)-Number(v.paid));if(!amount||Number(v.waiting)>0)throw new Error('Payment already in review or cleared.');if(mode==='CASH'){await c.execute("INSERT INTO wa_admission_receipts(receipt_id,request_id,message_id,mime,encrypted_file) VALUES (?,?,?,'cash','')",[createBusinessId('WRP',r.branch_id),id,message.id]);await c.execute("UPDATE wa_admissions SET status='Receipt Review',hold_until=NULL WHERE request_id=?",[id]);}await c.commit();}catch(e){await c.rollback();await sendWhatsAppSessionMessage(phone,name,'admission_payment_error',e.message);return true;}finally{c.release();}await saveWhatsAppSession(phone,name,a.branch_id,'Idle');await sendWhatsAppSessionMessage(phone,name,'admission_payment_mode',mode==='CASH'?`Cash payment request ₹${wpMoney(amount)} recorded. Give cash to the branch administrator. Payment confirmation will follow actual verification; official receipt after final admission.`:`Pay ₹${wpMoney(amount)} to UPI ${ADMISSION_UPI}. Send screenshot in this chat. Do not pay twice.`);return true;}

// v1.16.1: WhatsApp member payment requests. All ledger writes reuse existing accounting transactions.
const WP_KEY = String(process.env.WHATSAPP_PAYMENT_ADMIN_KEY || WA_DIAG_KEY || '');
const wpHash = x=>crypto.createHash('sha256').update(String(x)).digest('hex');
const wpRef = x=>cleanText(x,160).replace(/\s+/g,'').toUpperCase();
const wpMoney = x=>Number(x||0).toFixed(2);
function wpReceiptUrl(receipt){const expires=String(Math.floor(Date.now()/1000)+30*86400),sig=crypto.createHmac('sha256',LINK_SIGNING_SECRET).update(`wa-receipt|${receipt}|${expires}`).digest('hex');return `${PUBLIC_BASE_URL||'https://s9lghpnkdn.c39.airoapp.ai'}/wa-receipt?receipt=${encodeURIComponent(receipt)}&expires=${expires}&sig=${sig}`;}
function wpAdmin(req){if(req.staffAuthenticated!==true){const e=new Error('Admin session required');e.statusCode=401;throw e;}}
function wpNextMonth(day){const d=new Date(day.slice(0,7)+'-01T12:00:00Z');d.setUTCMonth(d.getUTCMonth()+1);return d.toISOString().slice(0,7);}
async function wpBalance(c,m,kind,month){if(!m||!['Active','Expired'].includes(m.membership_status))return 0;if(kind==='deposit'){const [[a]]=await c.execute("SELECT deposit_due FROM wa_admissions WHERE member_id=? AND status='Completed'",[m.member_id]);if(!a)return 0;const [[d]]=await c.execute('SELECT COALESCE(SUM(deposit_received),0) paid,COALESCE(SUM(refund_amount+deduction_amount),0) adjusted FROM deposits WHERE member_id=?',[m.member_id]);return Number(d.adjusted)>0?0:Math.max(0,Number(a.deposit_due)-Number(d.paid));}if(month<dateValueKey(m.joining_date).slice(0,7))return 0;if(m.application_id)await subEnsure();const plan=await subPlan(c,m);if(plan.declared_end&&month>dateValueKey(plan.declared_end).slice(0,7))return 0;const [[declined]]=await c.execute("SELECT COUNT(*) n FROM renewal_intents WHERE member_id=? AND renewal_month=? AND interest_status='Not Interested'",[m.member_id,month+'-01']);if(declined.n)return 0;const s=await paymentState(c,m.member_id,month,monthlyBillAmount(month,m.monthly_fee,m.joining_date));return Math.round(s.remainingAmount*100)/100;}
async function wpMembers(phone){const [rows]=await pool.execute("SELECT * FROM members WHERE membership_status IN ('Active','Expired') AND REPLACE(REPLACE(REPLACE(mobile_number,'+',''),' ',''),'-','') IN (?,?)",[phone,phone.slice(-10)]);return rows;}
async function wpOffer(m,kind,month,day=null){await subEnsure();const plan=await subPlan(pool,m);if(plan.declared_end&&dateValueKey(plan.declared_end)<dateKeyInZone())return null;const phone=whatsappPhoneE164(m.mobile_number);if(!phone||!whatsappRecipientAllowed(phone))return null;const [[contact]]=await pool.execute('SELECT consent_status FROM whatsapp_contacts WHERE phone_e164=?',[phone]);if(contact?.consent_status!=='Opted In')return null;const amount=await wpBalance(pool,m,kind,month);if(amount<=0.005)return null;const key=wpHash(`${m.member_id}|${kind}|${month}`),id=crypto.randomUUID();await pool.execute("INSERT IGNORE INTO wa_member_payments(id,active_key,member_id,branch_id,phone,kind,bill_month,requested_amount,status) VALUES (?,?,?,?,?,?,?,?, 'Offered')",[id,key,m.member_id,m.branch_id,phone,kind,month,amount]);const [[r]]=await pool.execute('SELECT * FROM wa_member_payments WHERE active_key=?',[key]);if(!r||r.phone!==phone||!['Offered','Awaiting UPI'].includes(r.status))return null;await pool.execute("UPDATE wa_member_payments SET requested_amount=? WHERE id=? AND status IN ('Offered','Awaiting UPI')",[amount,r.id]);const event=`WP:${r.id}:${day||crypto.randomUUID()}`;const text=`${kind==='deposit'?'Refundable deposit':`Subscription / renewal ${monthLabel(month)}`} reminder. Student ${m.member_id}; seat ${m.seat_number}. Outstanding Rs ${wpMoney(amount)}. Reply PAY to choose UPI or Cash. Reply STOP to opt out.`;await admissionQueue(pool,event,{phone,display_name:m.student_name},'member_payment_offer',text,r.id);return {id:r.id,event};}
async function wpDispatchOffer(r,contact){const day=String(r.event_id||'').match(/:(\d{4}-\d{2}-\d{2})$/);if(day&&day[1]!==dateKeyInZone())return {success:false,status:'Cancelled: stale reminder'};const [[p]]=await pool.execute('SELECT * FROM wa_member_payments WHERE id=?',[r.reference_id]);if(!p||!['Offered','Awaiting UPI'].includes(p.status))return {success:false,status:'Cancelled: payment in review or closed'};const [[m]]=await pool.execute('SELECT * FROM members WHERE member_id=?',[p.member_id]);if(day&&m&&wpAdmissionDay(m,day[1])){const [[a]]=await pool.execute("SELECT member_id FROM wa_admissions WHERE member_id=? AND status='Completed'",[m.member_id]);if(a)return {success:false,status:'Cancelled: admission day reminder'};}await subEnsure();const plan=m?await subPlan(pool,m):{};if(plan.declared_end&&dateValueKey(plan.declared_end)<dateKeyInZone())return {success:false,status:'Cancelled: declared subscription ended'};const amount=await wpBalance(pool,m,p.kind,p.bill_month);if(!amount||!m||whatsappPhoneE164(m.mobile_number)!==p.phone)return {success:false,status:'Cancelled: balance cleared or member changed'};const text=`${p.kind==='deposit'?'Refundable deposit':`Subscription / renewal ${monthLabel(p.bill_month)}`}\nStudent ${m.member_id}; seat ${m.seat_number}\nOutstanding ₹${wpMoney(amount)}. Select payment mode or reply PAY.`;if(contact.age!=null&&contact.age>=0&&contact.age<23*3600+55*60)return sendWhatsAppSessionMessage(p.phone,m.student_name,'member_payment_offer',text,{type:'button',body:{text},action:{buttons:[{type:'reply',reply:{id:`WP:UPI:${p.id}`,title:'Pay by UPI'}},{type:'reply',reply:{id:`WP:CASH:${p.id}`,title:'Pay by Cash'}}]}});return sendWhatsAppNotification({phone:p.phone,name:m.student_name,eventKey:'member_payment_offer',message:text.replace(/\n/g,' ')+' Reply PAY to continue.',reference:p.id});}
async function wpChoose(phone,name,id,mode){const c=await pool.getConnection();let r,amount;try{await c.beginTransaction();[[r]]=await c.execute('SELECT * FROM wa_member_payments WHERE id=? AND phone=? FOR UPDATE',[id,phone]);if(!r||!['Offered','Awaiting UPI'].includes(r.status))throw new Error('This request is no longer open.');const [[m]]=await c.execute('SELECT * FROM members WHERE member_id=? FOR UPDATE',[r.member_id]);if(!m||whatsappPhoneE164(m.mobile_number)!==phone)throw new Error('Member mismatch');amount=await wpBalance(c,m,r.kind,r.bill_month);if(amount<=0.005)throw new Error('No outstanding balance.');await c.execute('UPDATE wa_member_payments SET mode=?,status=?,requested_amount=? WHERE id=?',[mode,mode==='Cash'?'Cash Review':'Awaiting UPI',amount,id]);await c.commit();}catch(e){await c.rollback();return sendWhatsAppSessionMessage(phone,name,'payment_selection_error',e.message);}finally{c.release();}await saveWhatsAppSession(phone,name,r.branch_id,mode==='Cash'?'Idle':`WP:${id}`);return sendWhatsAppSessionMessage(phone,name,'payment_mode_selected',mode==='Cash'?`Cash request for ₹${wpMoney(amount)} recorded. Hand over the actual cash to our branch administrator. You will receive your receipt after approval.`:`Pay ₹${wpMoney(amount)} to UPI ${ADMISSION_UPI}. Send your screenshot or PDF in this chat. Do not pay again if already paid.`);}
// v1.16.3: student-initiated services. The registered WhatsApp number is the account key;
// ambiguous memberships are referred to staff. No client-supplied member ID is trusted.
const MS_MENU = [
  ['RENEW','Renew Subscription','Pay for your next subscription period'],
  ['FEE','Fee Due & Payment','Check and pay outstanding fees'],
  ['END','Enter Last Working Date','Request a subscription end date'],
  ['TRANSFER','Change Seat / Branch','Request a new seat or branch'],
  ['HISTORY','Previous Bills','View previous bills and receipts'],
  ['DEPOSIT','Deposit Status','View deposit and refund details'],
  ['DETAILS','My Subscription','View membership and validity'],
  ['COMPLAINT','Raise a Complaint','Report a facility or service issue'],
  ['CHAT','Chat with Admin','Send your query to our team'],
  ['PROFILE','Update Profile','Request a profile correction']
];
const MS_FORMER_MENU = MS_MENU.filter(([id])=>['HISTORY','DEPOSIT','DETAILS','CHAT'].includes(id)).concat([['NEW','New Admission','Apply for a new membership']]);
function msFormer(m){return ['Left','Terminated','Ended'].includes(m.membership_status);}
async function msFormerMembers(phone){const [rows]=await pool.execute("SELECT * FROM members WHERE membership_status IN ('Left','Terminated','Ended') AND REPLACE(REPLACE(REPLACE(mobile_number,'+',''),' ',''),'-','') IN (?,?) LIMIT 2",[phone,phone.slice(-10)]);return rows;}
const MS_COMPLAINTS = ['AC / Temperature','Wi-Fi / Internet','Lighting / Electrical','Drinking Water','Washroom / Cleaning','Noise Disturbance','Chair / Desk','Other Issues'];
const MS_REQUEST_SCHEMA = `CREATE TABLE IF NOT EXISTS wa_student_requests (
 request_id VARCHAR(100) NOT NULL PRIMARY KEY, member_id VARCHAR(160) NOT NULL,
 phone VARCHAR(24) NOT NULL, branch_id VARCHAR(160) NOT NULL, source_seat SMALLINT UNSIGNED NULL,
 kind VARCHAR(24) NOT NULL, category VARCHAR(80) NULL, description TEXT NOT NULL,
 target_branch_id VARCHAR(160) NULL, target_seat SMALLINT UNSIGNED NULL,
 status VARCHAR(24) NOT NULL DEFAULT 'Pending', staff_note TEXT NULL,
 mime VARCHAR(80) NULL, encrypted_file MEDIUMTEXT NULL,
 created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, reviewed_at DATETIME NULL,
 KEY idx_student_req_branch_status(branch_id,status,created_at), KEY idx_student_req_member(member_id,kind,status)
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
let msSchemaPromise;
function msEnsure(){if(!msSchemaPromise)msSchemaPromise=pool.query(MS_REQUEST_SCHEMA).catch(e=>{msSchemaPromise=null;throw e;});return msSchemaPromise;}
function msRow(id,title,description){return {id:'MS:'+id,title:cleanText(title,24),...(description?{description:cleanText(description,72)}:{})};}
function msList(phone,name,key,text,button,rows){
 if(!rows.length||rows.length>10)throw new Error('Invalid student service list');
 return sendWhatsAppSessionMessage(phone,name,key,text,{type:'list',body:{text},action:{button,sections:[{title:'Select an option',rows}]}});
}
function msButtons(phone,name,key,text,choices){return sendWhatsAppSessionMessage(phone,name,key,text,{type:'button',body:{text},action:{buttons:choices.map(([id,title])=>({type:'reply',reply:{id:'MS:'+id,title}}))}});}
async function msSession(phone){const [[s]]=await pool.execute('SELECT branch_id,conversation_state FROM whatsapp_sessions WHERE phone_e164=? AND expires_at>UTC_TIMESTAMP()',[phone]);return s||{};}
function msMemberName(m){return cleanText(m.student_name,80)||'Student';}
async function msSummary(m){await subEnsure();const p=await subPlan(pool,m);const end=dateValueKey(p.declared_end),expiry=dateValueKey(m.expiry_date),requested=dateValueKey(p.requested_end);return `Hi, ${msMemberName(m)}! 👋\nBranch: ${cleanText(m.branch_name||m.branch_id,100)}\nSeat: ${m.seat_number||'Not allocated'}\nCourse: ${cleanText(m.course_exam,80)||'Not recorded'}\nValid until: ${expiry||'Not recorded'}\nStatus: ${subDisplay(m.membership_status,expiry,end,dateKeyInZone(),await subLead())}${end?'\nDeclared last date: '+end:''}${requested?'\nRequested last date: '+requested+' (pending review)':''}`;}
async function msMenu(phone,name,m){
 // A greeting must not discard an already-open UPI proof upload session.
 const s=await msSession(phone);
 if(!String(s.conversation_state||'').startsWith('WP:'))await saveWhatsAppSession(phone,name,m.branch_id,'MS:MENU');
 const text=await msSummary(m)+'\n\nHow can we assist you today?'+(String(s.conversation_state||'').startsWith('WP:')?' You can also send your pending payment screenshot here.':'');
 return msList(phone,name,'member_menu',text,'Student Services',(msFormer(m)?MS_FORMER_MENU:MS_MENU).map(([id,title,desc])=>msRow('ACT:'+id,title,desc)));
}
async function msNotIdentified(phone,name){const text='We cannot uniquely identify your active membership using this number. Please chat with our admin to verify your account.';return sendWhatsAppSessionMessage(phone,name,'member_identity_required',text,{type:'button',body:{text},action:{buttons:[{type:'reply',reply:{id:'WF:CHAT',title:'Chat with Admin'}}]}});}
async function msPayment(phone,name,m,kind,contact){
 const today=dateKeyInZone(),current=today.slice(0,7),expiry=dateValueKey(m.expiry_date),month=kind==='RENEW'&&expiry>=today?wpNextMonth(expiry):current;
 await subEnsure();const plan=await subPlan(pool,m);const end=dateValueKey(plan.declared_end);
 if(kind==='RENEW'&&(plan.requested_end||end&&end<month+'-01'))return msButtons(phone,name,'member_renewal_exit','A departure date or request is on record. Please contact admin before renewing your subscription.',[['HOME','Main menu'],['ACT:CHAT','Chat with Admin']]);
 if(contact?.consent_status!=='Opted In'){
  await saveWhatsAppSession(phone,name,m.branch_id,'MS:CONSENT:'+kind);
  return msButtons(phone,name,'member_payment_consent','To continue, please confirm that you agree to receive WhatsApp payment and Study Centre service updates. You can reply STOP at any time.',[['CONSENT:'+kind,'Enable updates'],['HOME','Main menu']]);
 }
 const balance=await wpBalance(pool,m,'fee',month);const bounds=monthBounds(month);
 await saveWhatsAppSession(phone,name,m.branch_id,'MS:MENU');
 await sendWhatsAppSessionMessage(phone,name,'member_bill_summary',`${kind==='RENEW'?'Subscription renewal':'Fee balance'}\nPeriod: ${bounds.start} to ${bounds.end}\nOutstanding for this month: ₹${wpMoney(balance)}. ${kind==='FEE'?'Any other existing open payment offers will also be shown. ':''}If a previous payment is awaiting verification, do not pay again.`);
 // Reuse existing offer, UPI screenshot, cash approval, split-payment and receipt pipeline.
 return wpInbound(phone,name,{text:kind==='RENEW'?'RENEW':'PAY'},kind==='RENEW'?'RENEW':'PAY','');
}
function msDateInput(value,today){const raw=String(value||'').trim();const d=/^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);const iso=d?`${d[3]}-${d[2]}-${d[1]}`:raw;if(!/^\d{4}-\d{2}-\d{2}$/.test(iso))throw new Error('Enter a date in DD/MM/YYYY format.');return subDate(iso,today);}
async function msEndPrompt(phone,name,m){if(!m.application_id)return msButtons(phone,name,'member_end_unavailable','Please contact admin to record your leaving date for this membership.',[['HOME','Main menu'],['ACT:CHAT','Chat with Admin']]);await saveWhatsAppSession(phone,name,m.branch_id,'MS:ENDDATE');return sendWhatsAppSessionMessage(phone,name,'member_end_prompt','Kindly enter your intended last working date in DD/MM/YYYY format (for example, 31/12/2026). Reply HI to return to the menu.');}
async function msEndConfirm(phone,name,m,value){let date;try{date=msDateInput(value,dateKeyInZone());}catch(e){return sendWhatsAppSessionMessage(phone,name,'member_end_invalid','Please enter a valid date on or after today, in DD/MM/YYYY format.');}await saveWhatsAppSession(phone,name,m.branch_id,'MS:END:'+date);const d=await getMemberDepositData(m.member_id);return msButtons(phone,name,'member_end_confirm',`Last working date requested: ${date}\nDeposit currently held: ₹${wpMoney(d.deposit.availableBalance)}\nAdmin must approve this request. Your seat will not be released now. Refund settlement is handled separately.`,[['ENDYES','Confirm'],['ENDCHANGE','Change date'],['HOME','Main menu']]);}
function msShiftMonth(key,offset){const d=new Date(key+'-01T12:00:00Z');d.setUTCMonth(d.getUTCMonth()+offset);return d.toISOString().slice(0,7);}
async function msMonthMenu(phone,name,m,page=0){
 const current=dateKeyInZone().slice(0,7),joining=dateValueKey(m.joining_date).slice(0,7);const start=Number.isSafeInteger(page)&&page>=0&&page<=120?page:0;
 // Most recent eight months, plus All history and navigation (maximum ten rows).
 const count=start===0?8:7;const offset=start===0?0:8+(start-1)*7;
 const keys=Array.from({length:count},(_,i)=>msShiftMonth(current,-offset-i)).filter(k=>!joining||k>=joining);
 const rows=keys.map(k=>msRow('MONTH:'+k,monthLabel(k)));
 if(start===0)rows.push(msRow('MONTH:ALL','All Payment History'));
 else rows.push(msRow('MONTHPAGE:'+(start-1),'Newer months'));
 if(keys.length===count&&(!joining||msShiftMonth(keys.at(-1),-1)>=joining)&&start<120)rows.push(msRow('MONTHPAGE:'+(start+1),'Older months'));
 rows.push(...(rows.length<10&&start>0?[msRow('HOME','Main menu')]:[]));
 if(!rows.length)rows.push(msRow('HOME','Main menu'));
 await saveWhatsAppSession(phone,name,m.branch_id,'MS:MONTHS:'+start);
 return msList(phone,name,'member_receipt_months','Select a bill month to view the recorded payments and original receipt links. Reply HI to return to the menu.','Select month',rows);
}
async function msHistory(phone,name,m,scope,page=0){
 if(!['ALL','DEP'].includes(scope)&&!/^\d{4}-(0[1-9]|1[0-2])$/.test(scope))throw new Error('Invalid payment month');
 if(!Number.isSafeInteger(page)||page<0||page>10000)throw new Error('Invalid history page');
 let filter='',args=[m.member_id];
 if(scope==='DEP')filter=' AND deposit>0';
 else if(scope!=='ALL'){const b=monthBounds(scope);filter=' AND ((monthly_fee>0 AND period_from<=? AND period_to>=?) OR ((period_from IS NULL OR period_to IS NULL) AND payment_date>=? AND payment_date<=?))';args.push(b.end,b.start,b.start,b.end);}
 args.push(page*5);
 const [payments]=await pool.execute(`SELECT receipt_number,payment_date,period_from,period_to,total_amount,monthly_fee,deposit FROM payments WHERE member_id=? AND receipt_number IS NOT NULL AND receipt_number<>'' AND LOWER(COALESCE(payment_type,'')) NOT LIKE '%refund%'${filter} ORDER BY payment_date DESC,id DESC LIMIT 6 OFFSET ?`,args);
 const title=scope==='ALL'?'Payment history':scope==='DEP'?'Deposit receipts':monthLabel(scope);
 let text=`${title} — page ${page+1}`;
 if(scope!=='ALL'&&scope!=='DEP'&&scope>=dateValueKey(m.joining_date).slice(0,7)&&scope<=dateKeyInZone().slice(0,7)){
  const info=await getMemberRenewalData(m.member_id,scope);const outstanding=!msFormer(m)&&scope===dateKeyInZone().slice(0,7)?await wpBalance(pool,m,'fee',scope):0;
  text+=`\nRecorded fee payments allocated to this period: ₹${wpMoney(info.member.paidAmount)}.${!msFormer(m)&&scope===dateKeyInZone().slice(0,7)?' Current calculated outstanding: ₹'+wpMoney(outstanding)+'.':' For historical fee adjustments or outstanding balances, please contact the branch.'}`;
 }
 if(!payments.length)text+='\nNo matching receipts found.';
 for(const r of payments.slice(0,5))text+=`\n\n${cleanText(r.receipt_number,160)} · ${dateValueKey(r.payment_date)||'Date not recorded'}\nReceived ₹${wpMoney(r.total_amount)}${r.period_from?' · '+dateValueKey(r.period_from)+' to '+dateValueKey(r.period_to):''}\n${wpReceiptUrl(r.receipt_number)}`;
 text+='\n\nReceipt links are private. Open a link to print or save the original receipt as PDF.';
 await saveWhatsAppSession(phone,name,m.branch_id,`MS:HIST:${scope}:${page}`);
 await sendWhatsAppSessionMessage(phone,name,'member_receipt_history',text);
 const nav=[];if(page>0)nav.push(['HPAGE:'+scope+':'+(page-1),'Previous page']);if(payments.length>5)nav.push(['HPAGE:'+scope+':'+(page+1),'Next page']);nav.push(['HOME','Main menu']);
 return msButtons(phone,name,'member_receipt_navigation','View more receipts or return to Student Services.',nav);
}
async function msDeposit(phone,name,m){
 const info=await getMemberDepositData(m.member_id),d=info.deposit;
 await subEnsure();const [refunds]=await pool.execute('SELECT voucher_number FROM deposit_refund_vouchers WHERE member_id=? ORDER BY created_at DESC LIMIT 5',[m.member_id]);
 let text=`Security deposit\nReceived: ₹${wpMoney(d.originalDeposit)}\nRemaining to collect: ${info.depositRemaining===null?'Confirm with branch':'₹'+wpMoney(info.depositRemaining)}\nRefunded: ₹${wpMoney(d.refundedAmount)}\nAdjustments / forfeitures: ₹${wpMoney(d.adjustedAmount+d.forfeitedAmount)}\nHeld balance: ₹${wpMoney(d.availableBalance)}\nStatus: ${d.depositStatus}`;
 await saveWhatsAppSession(phone,name,m.branch_id,'MS:DEPOSIT');
 await sendWhatsAppSessionMessage(phone,name,'member_deposit_status',text);
 if(refunds.length)await sendWhatsAppSessionMessage(phone,name,'member_deposit_vouchers','Latest refund vouchers:\n'+refunds.map(r=>refundVoucherUrl(r.voucher_number)).join('\n'));
 const choices=[['MONTH:DEP','Deposit receipts'],['HOME','Main menu']];if(!msFormer(m)&&Number(info.depositRemaining)>0)choices.splice(1,0,['ACT:CHAT','Chat to pay balance']);
 return msButtons(phone,name,'member_deposit_options','Choose an option. Contact the branch for refund processing or any deposit discrepancy.',choices);
}
async function msAvailableSeats(branch){
 const [seats]=await pool.execute(`SELECT s.seat_number AS seatNumber FROM seats s WHERE s.branch_id=? AND LOWER(COALESCE(s.status,''))='available' AND NOT EXISTS (SELECT 1 FROM daily_walk_ins d WHERE d.branch_id COLLATE utf8mb4_unicode_ci=s.branch_id COLLATE utf8mb4_unicode_ci AND d.seat_number=s.seat_number AND d.visit_date=? AND d.status='Approved') ORDER BY s.seat_number`,[branch,dateKeyInZone()]);
 return seats.map(r=>Number(r.seatNumber)).filter(n=>Number.isInteger(n)&&n>0&&n<=65535);
}
async function msBranchMenu(phone,name,m,page=0){const branches=await getActiveBranches();const rows=branches.slice(page*8,page*8+8).map(b=>msRow('BR:'+b.branchId,b.branchName,b.branchId===m.branch_id?'Current branch — change seat':'Request branch transfer'));if(page>0)rows.push(msRow('BRPAGE:'+(page-1),'Previous branches'));if((page+1)*8<branches.length)rows.push(msRow('BRPAGE:'+(page+1),'More branches'));if(!rows.length)rows.push(msRow('HOME','Main menu'));await saveWhatsAppSession(phone,name,m.branch_id,'MS:BRANCH:'+page);return msList(phone,name,'member_transfer_branch','Select your desired branch. Your current seat stays allocated until admin approves a transfer.','Select branch',rows);}
async function msSeatMenu(phone,name,m,branchId,page=0){const branch=await getBranch(pool,branchId);if(!branch||branch.status!=='Active')return msBranchMenu(phone,name,m);const seats=await msAvailableSeats(branchId),rows=seats.slice(page*7,page*7+7).map(n=>msRow('SEAT:'+n,'Seat '+n));if(seats.length)rows.push(msRow('SEAT:ANY','Any available seat'));if(page>0)rows.push(msRow('SEATPAGE:'+(page-1),'Previous seats'));if((page+1)*7<seats.length)rows.push(msRow('SEATPAGE:'+(page+1),'More seats'));if(!rows.length)rows.push(msRow('HOME','Main menu'));await saveWhatsAppSession(phone,name,branchId,'MS:SEATS:'+page);return msList(phone,name,'member_transfer_seats',`${cleanText(branch.branchName,120)}\n${seats.length?'Select a preferred available seat. Availability is checked again during admin approval.':'No seats are currently available. Reply HI to choose another service.'}`,'Select seat',rows);}
async function msTransferConfirm(phone,name,m,branchId,choice){const branch=await getBranch(pool,branchId),seats=await msAvailableSeats(branchId);if(!branch||branch.status!=='Active'||!seats.length||choice!=='ANY'&&!seats.includes(Number(choice)))return msButtons(phone,name,'member_transfer_stale','That seat is no longer available. Please choose again.',[['ACT:TRANSFER','Choose again'],['HOME','Main menu']]);await saveWhatsAppSession(phone,name,branchId,'MS:TC:'+choice);return msButtons(phone,name,'member_transfer_confirm',`Current: ${cleanText(m.branch_name||m.branch_id,100)} / seat ${m.seat_number}\nRequested: ${cleanText(branch.branchName,100)} / ${choice==='ANY'?'Any available seat':'Seat '+choice}\nAdmin will review availability and any fee differences. No seat is reserved or released yet.`,[['TCYES','Confirm request'],['HOME','Main menu']]);}
async function msCreateRequest(phone,m,message,kind,details={}){
 await msEnsure();const id='SR-'+(message.id?crypto.createHash('sha256').update(phone+'|'+message.id).digest('hex'):crypto.randomUUID());const c=await pool.getConnection();try{await c.beginTransaction();const [[latest]]=await c.execute('SELECT * FROM members WHERE member_id=? FOR UPDATE',[m.member_id]);if(!latest||!['Active','Expired'].includes(latest.membership_status)||whatsappPhoneE164(latest.mobile_number)!==phone||String(latest.branch_id)!==String(m.branch_id)||Number(latest.seat_number)!==Number(m.seat_number))throw new Error('Membership changed. Reply HI to restart.');
 const [[duplicate]]=await c.execute('SELECT request_id FROM wa_student_requests WHERE request_id=?',[id]);if(duplicate){await c.commit();return {id:duplicate.request_id,existing:true};}
 if(kind==='Seat Transfer'){const [[pending]]=await c.execute("SELECT request_id FROM wa_student_requests WHERE member_id=? AND kind='Seat Transfer' AND status IN ('Pending','In Progress') LIMIT 1",[m.member_id]);if(pending){await c.commit();return {id:pending.request_id,existing:true};}}
 await c.execute(`INSERT INTO wa_student_requests(request_id,member_id,phone,branch_id,source_seat,kind,category,description,target_branch_id,target_seat,mime,encrypted_file,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP())`,[id,m.member_id,phone,m.branch_id,m.seat_number||null,kind,details.category||null,cleanText(details.description,1500),details.branch||null,details.seat??null,details.file?.mime||null,details.file?.encrypted||null]);
 await c.commit();return {id,existing:false};}catch(e){await c.rollback();throw e;}finally{c.release();}
}
async function msRequestAck(phone,name,m,message,kind,details){const r=await msCreateRequest(phone,m,message,kind,details);await saveWhatsAppSession(phone,name,m.branch_id,'MS:MENU');return msButtons(phone,name,'member_request_received',`${r.existing?'A request is already on record.':'Your request has been submitted for admin review.'}\nReference: ${r.id.slice(0,15)}\n${kind==='Seat Transfer'?'Your current allocation remains unchanged until approval.':'Our team will review your request.'}`,[['HOME','Main menu'],['ACT:CHAT','Chat with Admin']]);}
async function msInbound(phone,name,message,normalized,interactiveId,contact){
 const action=interactiveId.startsWith('MS:')?interactiveId.slice(3):'';
 if(interactiveId&&!action)return false;
 if(!action&&(WA_GREETINGS.includes(normalized)||/^(PAY|RENEW|BALANCE|DEPOSIT|PAY FEE|PHOTO|UPLOAD PHOTO|ID PROOF|DOCUMENTS)$/.test(normalized)))return false;
 const s=await msSession(phone),state=String(s.conversation_state||'');
 if(!action&&!state.startsWith('MS:'))return false;
 // Leave legacy renewal keywords and attachment/document routes untouched outside data-entry steps.
 const dataEntry=['MS:ENDDATE','MS:PROFILE'].includes(state)||state.startsWith('MS:COMPLAINT:');
 if(!action&&!dataEntry&&(message.mediaId||!normalized||/^(YES|Y|1|NO|N|NOT INTERESTED|2|CONTINUE|UNDECIDED|LEAVE)$/.test(normalized)))return false;
 let members=await wpMembers(phone);if(!members.length)members=await msFormerMembers(phone);if(members.length!==1){await msNotIdentified(phone,name);return true;}const m=members[0];
 const home=()=>msMenu(phone,name,m),stale=()=>msButtons(phone,name,'member_option_expired','This option is no longer active. Reply HI or open the current menu.',[['HOME','Main menu']]);
 const menuAction=state==='MS:MENU'||state.startsWith('WP:');
 if(msFormer(m)&&!(/^(HOME|ACT:(CHAT|HISTORY|DEPOSIT|DETAILS|NEW)|MONTH:|MONTHPAGE:|HPAGE:)/.test(action))){await home();return true;}
 if(action==='HOME'||!action&&!dataEntry)await home();
 else if(action==='ACT:CHAT'&&(state.startsWith('MS:')||menuAction))await waBeginManualChat(phone,name);
 else if(action.startsWith('ACT:')&&(menuAction||action==='ACT:TRANSFER'&&state.startsWith('MS:'))){
  const key=action.slice(4);
  if(key==='NEW'&&msFormer(m))await waStartVisitor(phone,name);
  else if(key==='RENEW'||key==='FEE')await msPayment(phone,name,m,key,contact);
  else if(key==='END')await msEndPrompt(phone,name,m);
  else if(key==='TRANSFER')await msBranchMenu(phone,name,m);
  else if(key==='HISTORY')await msMonthMenu(phone,name,m);
  else if(key==='DEPOSIT')await msDeposit(phone,name,m);
  else if(key==='DETAILS'){await saveWhatsAppSession(phone,name,m.branch_id,'MS:MENU');await msButtons(phone,name,'member_subscription_details',await msSummary(m)+`\nMonthly fee: ₹${wpMoney(m.monthly_fee)}`,[['HOME','Main menu'],['ACT:CHAT','Chat with Admin']]);}
  else if(key==='COMPLAINT'){await saveWhatsAppSession(phone,name,m.branch_id,'MS:CATEGORY');await msList(phone,name,'member_complaint_categories','Select the type of complaint.','Select category',MS_COMPLAINTS.map((v,i)=>msRow('CAT:'+i,v)));}
  else if(key==='PROFILE'){await saveWhatsAppSession(phone,name,m.branch_id,'MS:PROFILE');await sendWhatsAppSessionMessage(phone,name,'member_profile_prompt','Please type the profile detail you want corrected, for example your course or email. Do not send Aadhaar, passwords or banking details. Admin will verify changes before updating your record.');}
  else await stale();
 }else if(/^CONSENT:(RENEW|FEE)$/.test(action)&&state==='MS:'+action){await saveWhatsAppConsent(phone,name,m.branch_id,'WhatsApp student services explicit opt-in');await msPayment(phone,name,m,action.split(':')[1],{consent_status:'Opted In'});}
 else if(!action&&state==='MS:ENDDATE'&&!message.mediaId)await msEndConfirm(phone,name,m,message.text);
 else if(action==='ENDCHANGE'&&state.startsWith('MS:END:'))await msEndPrompt(phone,name,m);
 else if(action==='ENDYES'&&/^MS:END:\d{4}-\d{2}-\d{2}$/.test(state)){const date=state.slice(7);await subInbound(phone,name,'LEAVE '+date);await saveWhatsAppSession(phone,name,m.branch_id,'MS:MENU');}
 else if(/^MONTHPAGE:\d+$/.test(action)&&state.startsWith('MS:MONTHS:'))await msMonthMenu(phone,name,m,Number(action.slice(10)));
 else if(/^MONTH:(ALL|\d{4}-(0[1-9]|1[0-2]))$/.test(action)&&state.startsWith('MS:MONTHS:'))await msHistory(phone,name,m,action.slice(6));
 else if(action==='MONTH:DEP'&&state==='MS:DEPOSIT')await msHistory(phone,name,m,'DEP');
 else if(/^HPAGE:(ALL|DEP|\d{4}-(0[1-9]|1[0-2])):\d+$/.test(action)&&state.startsWith('MS:HIST:')){const [,scope,page]=action.split(':');if(state.split(':')[2]===scope)await msHistory(phone,name,m,scope,Number(page));else await stale();}
 else if(/^BRPAGE:\d+$/.test(action)&&state.startsWith('MS:BRANCH:'))await msBranchMenu(phone,name,m,Math.min(100,Number(action.slice(7))));
 else if(action.startsWith('BR:')&&state.startsWith('MS:BRANCH:'))await msSeatMenu(phone,name,m,action.slice(3));
 else if(/^SEATPAGE:\d+$/.test(action)&&state.startsWith('MS:SEATS:'))await msSeatMenu(phone,name,m,s.branch_id,Math.min(10000,Number(action.slice(9))));
 else if(/^SEAT:(ANY|\d+)$/.test(action)&&state.startsWith('MS:SEATS:'))await msTransferConfirm(phone,name,m,s.branch_id,action.slice(5));
 else if(action==='TCYES'&&/^MS:TC:(ANY|\d+)$/.test(state)){const choice=state.slice(6),branch=await getBranch(pool,s.branch_id),seats=await msAvailableSeats(s.branch_id);if(!branch||branch.status!=='Active'||!seats.length||choice!=='ANY'&&!seats.includes(Number(choice)))await msTransferConfirm(phone,name,m,s.branch_id,choice);else await msRequestAck(phone,name,m,message,'Seat Transfer',{branch:s.branch_id,seat:choice==='ANY'?null:Number(choice),description:'Student requested '+(choice==='ANY'?'any available seat':'seat '+choice)+' at '+branch.branchName});}
 else if(/^CAT:\d+$/.test(action)&&state==='MS:CATEGORY'&&MS_COMPLAINTS[Number(action.slice(4))]){const i=Number(action.slice(4));await saveWhatsAppSession(phone,name,m.branch_id,'MS:COMPLAINT:'+i);await sendWhatsAppSessionMessage(phone,name,'member_complaint_prompt',`Category: ${MS_COMPLAINTS[i]}. Please describe the issue in a message, or send a photo with a caption (optional, maximum 5 MB).`);}
 else if(!action&&state.startsWith('MS:COMPLAINT:')){const category=MS_COMPLAINTS[Number(state.slice(13))],description=cleanText(message.text,1500);if(!category||!description&&!message.mediaId)await stale();else{let file=null;if(message.mediaId){try{file=await admissionMedia(message.mediaId);if(!file.mime.startsWith('image/'))throw new Error('Image required');}catch(e){await sendWhatsAppSessionMessage(phone,name,'member_complaint_media_error','Please resend a supported photo under 5 MB or type the description without an attachment.');return true;}}await msRequestAck(phone,name,m,message,'Complaint',{category,description:description||'Photo supplied',file});}}
 else if(!action&&state==='MS:PROFILE'&&cleanText(message.text,1500)&&!message.mediaId)await msRequestAck(phone,name,m,message,'Profile Update',{description:cleanText(message.text,1500)});
 else await stale();
 return true;
}
async function msAdminList(branch){
 await msEnsure();await subEnsure();await ensureAdmissionTables();const b=cleanText(branch,160);if(!b)throw new Error('Select a branch');
 const [rows]=await pool.execute(`SELECT r.request_id,r.member_id,r.phone,r.branch_id,r.source_seat,r.kind,r.category,r.description,r.target_branch_id,r.target_seat,r.status,r.staff_note,r.mime,r.created_at,r.reviewed_at,m.student_name,m.branch_id AS current_branch,m.seat_number AS current_seat,t.branch_name AS target_branch_name FROM wa_student_requests r LEFT JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci=r.member_id COLLATE utf8mb4_unicode_ci LEFT JOIN branches t ON t.branch_id COLLATE utf8mb4_unicode_ci=r.target_branch_id COLLATE utf8mb4_unicode_ci WHERE r.branch_id=? ORDER BY (r.status IN ('Pending','In Progress')) DESC,r.created_at DESC LIMIT 500`,[b]);
 const [exits]=await pool.execute(`SELECT m.member_id,m.student_name,m.seat_number,p.requested_end FROM subscription_plans p JOIN members m ON m.application_id COLLATE utf8mb4_unicode_ci=p.application_id COLLATE utf8mb4_unicode_ci WHERE m.branch_id=? AND p.exit_state='Requested' AND m.membership_status IN ('Active','Expired') ORDER BY p.requested_end LIMIT 500`,[b]);
 const [payments]=await pool.execute(`SELECT p.id,p.member_id,p.kind,p.bill_month,p.status,p.requested_amount,m.student_name,m.seat_number FROM wa_member_payments p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci=p.member_id COLLATE utf8mb4_unicode_ci WHERE p.branch_id=? AND p.status IN ('Offered','Awaiting UPI','UPI Review','Cash Review') ORDER BY p.created_at DESC LIMIT 500`,[b]);
 return {success:true,rows:rows.map(r=>({...r,created_at:formatDateTimeForWeb(r.created_at),reviewed_at:formatDateTimeForWeb(r.reviewed_at)})),exits:exits.map(r=>({...r,requested_end:dateValueKey(r.requested_end)})),payments};
}
async function msAdminFile(id){await msEnsure();const [[r]]=await pool.execute('SELECT mime,encrypted_file FROM wa_student_requests WHERE request_id=?',[cleanText(id,100)]);if(!r?.encrypted_file)throw new Error('No complaint attachment');return {success:true,mime:r.mime,base64:admissionFileDecrypt(r.encrypted_file).toString('base64')};}
async function msReview(data){
 await msEnsure();const id=cleanText(data?.id,100),action=cleanText(data?.action,24),note=cleanText(data?.note,1500);if(!id||!note||!['Approve','Reject','In Progress','Resolve'].includes(action))throw new Error('Enter an action and staff remarks');
 const [[r]]=await pool.execute('SELECT request_id,member_id,kind,target_branch_id,target_seat,status,phone FROM wa_student_requests WHERE request_id=?',[id]);if(!r||!['Pending','In Progress'].includes(r.status))throw new Error('Request already closed or not found');
 if(action==='Approve'){if(r.kind!=='Seat Transfer')throw new Error('Only a seat transfer can be approved here');if(data.verified!==true)throw new Error('Confirm the membership and destination seat before approval');const seat=r.target_seat==null?Number(data.seat):Number(r.target_seat);if(!Number.isInteger(seat)||seat<1||seat>65535)throw new Error('Select an available seat number');return transferMemberSeat({memberId:r.member_id,destinationBranchId:r.target_branch_id,destinationSeatNumber:seat,remarks:note},id);}
 if(action==='Resolve'&&r.kind==='Seat Transfer')throw new Error('Use Approve or Reject for a transfer');
 if(action==='Resolve'&&r.kind==='Profile Update'&&data.verified!==true)throw new Error('Confirm that the profile correction has been verified and handled');
 const status=action==='Reject'?'Rejected':action==='Resolve'?'Resolved':'In Progress';const [updated]=await pool.execute("UPDATE wa_student_requests SET status=?,staff_note=?,reviewed_at=UTC_TIMESTAMP() WHERE request_id=? AND status IN ('Pending','In Progress')",[status,note,id]);if(!updated.affectedRows)throw new Error('Request changed; refresh');
 let delivery={success:false,status:'Member contact changed or unavailable'};const [[m]]=await pool.execute('SELECT mobile_number,student_name FROM members WHERE member_id=?',[r.member_id]);if(m&&whatsappPhoneE164(m.mobile_number)===r.phone)delivery=await refundNotify({phone:r.phone,name:m.student_name,eventKey:'student_request_update',message:`Your ${r.kind.toLowerCase()} request ${id.slice(0,15)} is ${status.toLowerCase()}. ${note}`,reference:id});return {success:true,status,delivery};
}

async function wpInbound(phone,name,message,normalized,interactiveId){
 const [[contact]]=await pool.execute('SELECT consent_status FROM whatsapp_contacts WHERE phone_e164=?',[phone]);
 try{if(await msInbound(phone,name,message,normalized,interactiveId,contact))return true;}catch(e){waLog('STUDENT_SERVICE_FAILED',{error:waError(e)});await sendWhatsAppSessionMessage(phone,name,'member_service_error','Unable to complete this student service request. Please reply HI and try again, or chat with admin. If you already made a payment, do not pay again.');return true;}
 if(interactiveId.startsWith('WP:')){if(contact?.consent_status!=='Opted In'){await sendWhatsAppSessionMessage(phone,name,'payment_consent','Please contact the branch to enable WhatsApp service updates.');return true;}const [,mode,id]=interactiveId.split(':');if(['UPI','CASH'].includes(mode))await wpChoose(phone,name,id,mode==='UPI'?'UPI':'Cash');return true;}
 if(message.mediaId){const [[s]]=await pool.execute('SELECT conversation_state FROM whatsapp_sessions WHERE phone_e164=? AND expires_at>UTC_TIMESTAMP()',[phone]);if(!s?.conversation_state?.startsWith('WP:'))return false;if(contact?.consent_status!=='Opted In')return true;const id=s.conversation_state.slice(3);try{const file=await admissionMedia(message.mediaId);const [updated]=await pool.execute("UPDATE wa_member_payments SET status='UPI Review',mime=?,encrypted_file=?,message_id=? WHERE id=? AND phone=? AND status='Awaiting UPI'",[file.mime,file.encrypted,message.id,id,phone]);if(!updated.affectedRows)throw new Error('No payment awaiting screenshot');await saveWhatsAppSession(phone,name,null,'Idle');await sendWhatsAppSessionMessage(phone,name,'member_payment_received','Payment screenshot received. Our accounts team will verify the actual bank credit. Please do not pay again.');}catch(e){waLog('PAYMENT_UPLOAD_FAILED',{error:waError(e)});await sendWhatsAppSessionMessage(phone,name,'member_payment_upload_error','Unable to accept screenshot. Send a clear image or PDF under 5 MB, or contact the branch.');}return true;}
 const greeting=['HI','HELLO','HEY','START','MENU','GOOD MORNING','GOOD AFTERNOON','GOOD EVENING'].includes(normalized);if(!greeting&&!['PAY','RENEW','BALANCE','DEPOSIT','PAY FEE'].includes(normalized))return false;
 const members=await wpMembers(phone);if(!members.length){if(greeting){const former=await msFormerMembers(phone);if(former.length===1){await msMenu(phone,name,former[0]);return true;}}return false;}if(members.length!==1){const text='More than one membership uses this number. Contact your branch to select the correct account.';await sendWhatsAppSessionMessage(phone,name,'member_multiple',text,{type:'button',body:{text},action:{buttons:[{type:'reply',reply:{id:'WF:CHAT',title:'Chat with Admin'}}]}});return true;}
 const m=members[0];if(greeting){await msMenu(phone,name,m);return true;}
 if(contact?.consent_status!=='Opted In'){await sendWhatsAppSessionMessage(phone,name,'payment_consent','Please contact the branch to enable WhatsApp service updates.');return true;}
 const current=dateKeyInZone().slice(0,7),month=normalized==='RENEW'&&dateValueKey(m.expiry_date)>=dateKeyInZone()?wpNextMonth(dateValueKey(m.expiry_date)):current,kind=normalized==='DEPOSIT'?'deposit':'fee';
 const offer=await wpOffer(m,kind,kind==='deposit'?'':month);if(offer)await admissionDispatch(offer.event);let other=0;if(['PAY','BALANCE','PAY FEE'].includes(normalized)){const [pending]=await pool.execute("SELECT * FROM wa_member_payments WHERE member_id=? AND phone=? AND status IN ('Offered','Awaiting UPI') ORDER BY created_at LIMIT 10",[m.member_id,phone]);for(const p of pending){if(p.id===offer?.id)continue;const result=await wpDispatchOffer({reference_id:p.id},{age:0});if(result.success)other++;}}if(!offer&&!other)await sendWhatsAppSessionMessage(phone,name,'member_payment_no_offer','No new payment is due for that item, or a request is already awaiting administrator verification. Contact your branch for details.');return true;
}
async function wpList(branch){await ensureAdmissionTables();const [rows]=await pool.execute(`SELECT p.id,p.member_id,p.branch_id,p.kind,p.bill_month,p.mode,p.requested_amount,p.status,p.mime,p.receipt_number,p.approved_amount,p.reason,p.created_at,m.student_name,m.seat_number,(SELECT COALESCE(w.message_status,o.status) FROM wa_admission_outbox o LEFT JOIN whatsapp_message_logs w ON w.provider_message_id COLLATE utf8mb4_unicode_ci=o.provider_message_id COLLATE utf8mb4_unicode_ci WHERE o.reference_id COLLATE utf8mb4_unicode_ci=p.id COLLATE utf8mb4_unicode_ci AND o.event_key IN ('member_payment_confirmed','member_receipt_resend') ORDER BY o.created_at DESC LIMIT 1) delivery_status FROM wa_member_payments p JOIN members m ON m.member_id COLLATE utf8mb4_unicode_ci=p.member_id COLLATE utf8mb4_unicode_ci WHERE p.branch_id=? ORDER BY p.created_at DESC LIMIT 500`,[branch]);return {success:true,rows};}
async function wpFile(id){const [[r]]=await pool.execute('SELECT mime,encrypted_file FROM wa_member_payments WHERE id=?',[id]);if(!r?.encrypted_file)throw new Error('Screenshot unavailable');return {success:true,mime:r.mime,base64:admissionFileDecrypt(r.encrypted_file).toString('base64')};}
async function wpReview(data){await ensureAdmissionTables();const [[r]]=await pool.execute('SELECT * FROM wa_member_payments WHERE id=?',[data.id]);if(!r||!['UPI Review','Cash Review'].includes(r.status))throw new Error('Request no longer awaiting review');if(data.reject===true){const reason=cleanText(data.reason,500);if(!reason)throw new Error('Reason required');const c=await pool.getConnection();const event=`WP:${r.id}:rejected`;try{await c.beginTransaction();const [u]=await c.execute("UPDATE wa_member_payments SET status='Rejected',reason=?,active_key=NULL WHERE id=? AND status IN ('UPI Review','Cash Review')",[reason,r.id]);if(!u.affectedRows)throw new Error('Already reviewed');await admissionQueue(c,event,{phone:r.phone},'member_payment_rejected',`Payment request rejected: ${reason}. Reply ${r.kind==='deposit'?'DEPOSIT':'PAY'} to start again.`,r.id);await c.commit();}catch(e){await c.rollback();throw e}finally{c.release();}return {success:true,delivery:await admissionDispatch(event)};}
 const amount=Number(data.amount),date=parseDate(data.paymentDate),reference=r.mode==='UPI'?wpRef(data.reference):'';if(data.verified!==true||!validMoney(data.amount)||amount<=0||!date||date>dateKeyInZone()||r.mode==='UPI'&&!reference)throw new Error('Actual payment verification, positive amount, date and UTR (UPI) required.');const params={memberId:r.member_id,billMonth:r.bill_month,paymentDate:date,paymentAmount:amount,amount,paymentMode:r.mode,paymentReference:reference,referenceNumber:reference,remarks:`WhatsApp request ${r.id}`};return r.kind==='deposit'?collectMemberDeposit(params,r.id):renewMembership(params,r.id);}
async function wpLock(c,id,m,mode,amount,reference,kind,month){if(!id)return;const [[p]]=await c.execute('SELECT * FROM wa_member_payments WHERE id=? FOR UPDATE',[id]);if(!p||p.member_id!==m.member_id||p.kind!==kind||p.mode!==mode||p.bill_month!==month||!['UPI Review','Cash Review'].includes(p.status)||p.phone!==whatsappPhoneE164(m.mobile_number))throw new Error('Payment request changed; refresh queue');if(amount>await wpBalance(c,m,kind,month)+0.005)throw new Error('Payment exceeds current balance');if(mode==='UPI'){const ref=wpRef(reference);if(!ref)throw new Error('UTR required');const [[a]]=await c.execute("SELECT COUNT(*) n FROM payments WHERE UPPER(REPLACE(reference_number,' ',''))=?",[ref]);const [[b]]=await c.execute("SELECT COUNT(*) n FROM wa_admission_receipts WHERE utr=? AND status='Verified'",[ref]);if(a.n||b.n)throw new Error('UTR already recorded');await c.execute('INSERT INTO wa_payment_utrs(utr,request_id) VALUES (?,?)',[ref,id]);}}
async function wpFinish(c,id,m,receipt,amount,mode,balance){if(!id)return;await c.execute("UPDATE wa_member_payments SET status='Approved',active_key=NULL,receipt_number=?,approved_amount=?,reviewed_at=UTC_TIMESTAMP() WHERE id=?",[receipt,amount,id]);await admissionQueue(c,`WP:${id}:approved`,{phone:whatsappPhoneE164(m.mobile_number),display_name:m.student_name},'member_payment_confirmed',`Payment confirmed. Student ${m.member_id}; seat ${m.seat_number}. Received ₹${wpMoney(amount)} by ${mode}. Balance ₹${wpMoney(balance)}. Receipt ${receipt}: ${wpReceiptUrl(receipt)}. Thank you.`,id);}
// New admissions receive their confirmation on approval day, not an automatic payment prompt.
function wpAdmissionDay(m,day){const created=m?.created_date;if(!created)return false;const d=new Date(created);return !Number.isNaN(d.getTime())&&dateKeyInZone(d)>=day;}
let wpTickRunning=false;
async function wpTick(){if(wpTickRunning||restoreInProgress)return;wpTickRunning=true;try{await ensureAdmissionTables();await ensureWhatsAppTables();const day=dateKeyInZone(),hour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:TZ,hour:'2-digit',hourCycle:'h23'}).format(new Date())),settings=await admissionReminderSettings();
 if(settings.enabled&&hour>=settings.hour&&hour<=19){const [rows]=await pool.execute("SELECT * FROM members WHERE membership_status IN ('Active','Expired') AND joining_date<=?",[day]);for(const m of rows){if(!whatsappRecipientAllowed(whatsappPhoneE164(m.mobile_number)))continue;try{const month=day.slice(0,7),joining=dateValueKey(m.joining_date).slice(0,7);const [[a]]=await pool.execute("SELECT member_id FROM wa_admissions WHERE member_id=? AND status='Completed'",[m.member_id]);if(a&&wpAdmissionDay(m,day))continue;const months=new Set([month]);if(a&&joining<month)months.add(joining);const [tracked]=await pool.execute("SELECT DISTINCT bill_month FROM wa_member_payments WHERE member_id=? AND kind='fee' AND bill_month<? AND status IN ('Offered','Awaiting UPI','Approved')",[m.member_id,month]);for(const x of tracked)months.add(x.bill_month);const expiry=dateValueKey(m.expiry_date);if(expiry&&expiry>=day&&(Date.parse(expiry)-Date.parse(day))/86400000<=await subLead())months.add(wpNextMonth(expiry));for(const bill of months)await wpOffer(m,'fee',bill,day);if(a)await wpOffer(m,'deposit','',day);}catch(e){waLog('PAYMENT_REMINDER_MEMBER_FAILED',{error:waError(e)});}}}
 const [events]=await pool.query("SELECT event_id FROM wa_admission_outbox WHERE status='Pending' AND (event_key LIKE 'member_payment_%' OR event_key='member_receipt_resend' OR event_key='registration_received') ORDER BY created_at LIMIT 30");for(const e of events)await admissionDispatch(e.event_id);
}catch(e){waLog('PAYMENT_REMINDER_FAILED',{error:waError(e)});}finally{wpTickRunning=false;}}

async function a151SendReceipt(receiptNo){
  const {receipt}=await getReceiptDetails(receiptNo);
  const [[m]]=await pool.execute('SELECT mobile_number,student_name FROM members WHERE member_id=?',[receipt.memberId]);
  if(!m)throw new Error('Receipt has no linked member. Contact the branch.');
  const phone=whatsappPhoneE164(m.mobile_number);if(!phone||!whatsappRecipientAllowed(phone))throw new Error('Recipient is not allowed in the current WhatsApp mode.');
  const event='RECEIPT:'+crypto.randomUUID();await admissionQueue(pool,event,{phone,display_name:m.student_name},'member_receipt_resend',`Payment receipt ${receipt.receiptNumber}. Amount received ₹${wpMoney(receipt.totalAmount)}. View / print: ${wpReceiptUrl(receipt.receiptNumber)}`,receipt.receiptNumber);
  return {success:true,delivery:await admissionDispatch(event)};
}

let subInit;
function subEnsure(){if(!subInit)subInit=(async()=>{for(const sql of SUB_SCHEMA)await pool.query(sql);})().catch(e=>{subInit=null;throw e});return subInit;}
const SUB_SCHEMA=["CREATE TABLE IF NOT EXISTS refund_used_references (reference_key VARCHAR(160) PRIMARY KEY, voucher_number VARCHAR(160) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci","CREATE TABLE IF NOT EXISTS fee_refunds (voucher_number VARCHAR(160) PRIMARY KEY, member_id VARCHAR(160) NOT NULL, branch_id VARCHAR(40) NOT NULL, refund_date DATE NOT NULL, amount DECIMAL(12,2) NOT NULL, mode VARCHAR(20) NOT NULL, upi_reference VARCHAR(160) UNIQUE NULL, details JSON NOT NULL, INDEX(member_id), INDEX(branch_id,refund_date)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci","CREATE TABLE IF NOT EXISTS refund_targets (member_id VARCHAR(160) PRIMARY KEY, fee_target DECIMAL(12,2) NOT NULL, deposit_target DECIMAL(12,2) NOT NULL, reason VARCHAR(1500) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci","CREATE TABLE IF NOT EXISTS deposit_refund_proofs (voucher_number VARCHAR(160) PRIMARY KEY,mime VARCHAR(100) NOT NULL,encrypted_file MEDIUMTEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci","CREATE TABLE IF NOT EXISTS deposit_refund_vouchers (voucher_number VARCHAR(160) PRIMARY KEY,member_id VARCHAR(160) NOT NULL,upi_reference VARCHAR(160) UNIQUE NULL,details JSON NOT NULL,created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci","CREATE TABLE IF NOT EXISTS subscription_plans (application_id VARCHAR(160) PRIMARY KEY, declared_end DATE NULL, requested_end DATE NULL, exit_state VARCHAR(30) NOT NULL DEFAULT 'None', actual_end DATE NULL, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci", "CREATE TABLE IF NOT EXISTS subscription_responses (member_id VARCHAR(160) NOT NULL, bill_month CHAR(7) NOT NULL, response VARCHAR(30) NOT NULL DEFAULT 'Pending', updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY(member_id,bill_month)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"];
function subDate(v,min){if(!v)return null;const x=String(v);if(!/^\d{4}-\d{2}-\d{2}$/.test(x)||parseDate(x)!==x||(min&&x<min))throw new Error('Choose a valid end date on or after joining.');return x;}
async function subCapture(c,applicationId,value,joining){const end=subDate(value,joining);await c.execute("INSERT INTO subscription_plans(application_id,declared_end,exit_state) VALUES (?,?,?) ON DUPLICATE KEY UPDATE declared_end=VALUES(declared_end),exit_state=VALUES(exit_state)",[applicationId,end,end?'Scheduled':'None']);}
async function subSettings(){const [[r]]=await pool.execute("SELECT value FROM app_settings WHERE setting='Subscription Confirmation Day'");return Math.min(28,Math.max(1,Number(r?.value)||20));}
async function subPlan(c,m){if(!m.application_id)return {};const [[p]]=await c.execute('SELECT * FROM subscription_plans WHERE application_id=?',[m.application_id]);return p||{};}
function subDisplay(status,expiry,end,today,lead=7){if(['Left','Terminated','Ended'].includes(status))return 'Ended';if(end&&end<today)return 'Expired — Initiate Refund';if(['Inactive','Suspended'].includes(status))return status;const days=expiry?Math.round((Date.parse(expiry)-Date.parse(today))/86400000):null;if(days===null)return 'Active';if(days<0)return `Renewal Overdue — ${-days} Day${days===-1?'':'s'}`;if(days<=lead)return days===0?'Renewal Due Today':`Renewal Due — ${days} Day${days===1?'':'s'}`;return 'Active';}
async function subLead(){const [[r]]=await pool.execute("SELECT value FROM app_settings WHERE setting='Fee Reminder Lead Days'");const n=Number(r?.value??7);return Number.isInteger(n)&&n>=0&&n<=31?n:7;}
async function subList(branch,month){await subEnsure();if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month||''))month=dateKeyInZone().slice(0,7);const [members]=await pool.execute('SELECT * FROM members WHERE branch_id=? ORDER BY seat_number',[branch]);const rows=[],lead=await subLead(),today=dateKeyInZone();for(const m of members){const p=await subPlan(pool,m);const [[r]]=await pool.execute('SELECT response FROM subscription_responses WHERE member_id=? AND bill_month=?',[m.member_id,wpNextMonth(month+'-01')]);const [[d]]=await pool.execute('SELECT COALESCE(SUM(deposit_received),0)-COALESCE(SUM(refund_amount),0)-COALESCE(SUM(deduction_amount),0) balance FROM deposits WHERE member_id=?',[m.member_id]);const end=dateValueKey(p.declared_end),expiry=dateValueKey(m.expiry_date),closed=['Left','Terminated'].includes(m.membership_status);let fee=0,nextFee=0;if(!closed&&dateValueKey(m.joining_date).slice(0,7)<=month)fee=(await paymentState(pool,m.member_id,month,monthlyBillAmount(month,m.monthly_fee,m.joining_date))).remainingAmount;if(!closed)nextFee=await wpBalance(pool,m,'fee',wpNextMonth(month+'-01'));rows.push({nextFee,memberId:m.member_id,name:m.student_name,seat:m.seat_number,status:m.membership_status,displayStatus:subDisplay(m.membership_status,expiry,end,today,lead),joining:dateValueKey(m.joining_date),expiry,end,requested:dateValueKey(p.requested_end),actual:dateValueKey(p.actual_end),exitState:p.exit_state||'None',response:r?.response||'Pending',fee,deposit:Math.max(0,Number(d.balance)),ending:!closed&&end.slice(0,7)===month,expiring:!closed&&expiry.slice(0,7)===month});}const [[a]]=await pool.execute("SELECT COUNT(*) n FROM seats WHERE branch_id=? AND status='Available'",[branch]);return {success:true,rows,available:Number(a.n),day:await subSettings(),month};}
async function subEdit(data){await subEnsure();const c=await pool.getConnection();try{await c.beginTransaction();const [[m]]=await c.execute('SELECT * FROM members WHERE member_id=? FOR UPDATE',[data.memberId]);if(!m||!m.application_id||['Left','Terminated'].includes(m.membership_status))throw new Error('Active membership record required');const p=await subPlan(c,m);let end=subDate(data.end,m.joining_date?dateValueKey(m.joining_date):null);if(data.action==='approve'){if(p.exit_state!=='Requested'||!p.requested_end)throw new Error('No pending exit request');end=dateValueKey(p.requested_end);}if(data.action==='reject'){if(p.exit_state!=='Requested')throw new Error('No pending request');await c.execute("UPDATE subscription_plans SET requested_end=NULL,exit_state=IF(declared_end IS NULL,'None','Scheduled') WHERE application_id=?",[m.application_id]);}else{await subCapture(c,m.application_id,end,dateValueKey(m.joining_date));await c.execute('UPDATE subscription_plans SET requested_end=NULL,exit_state=? WHERE application_id=?',[end?'Scheduled':'None',m.application_id]);}await c.execute("INSERT INTO audit_logs(log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Updated','Subscription',?,?,'Staff')",[createBusinessId('LOG',m.branch_id),m.branch_id,m.member_id,`End date ${end||'not declared'}; ${data.action||'edit'}`]);await c.commit();return {success:true};}catch(e){await c.rollback();throw e}finally{c.release();}}
async function subClose(data){await subEnsure();const [[m]]=await pool.execute('SELECT * FROM members WHERE member_id=?',[data.memberId]);if(!m)throw new Error('Member not found');const p=await subPlan(pool,m);if(!data.confirmEarly&&(p.exit_state==='Requested'||!p.declared_end||dateValueKey(p.declared_end)>dateKeyInZone()))throw new Error('Declared leaving date has not arrived');return changeMemberStatus({memberId:m.member_id,newStatus:'Left',remarks:cleanText(data.remarks,1500)||'Scheduled exit confirmed by staff'});}
async function subInbound(phone,name,normalized){const match=normalized.match(/^(CONTINUE|UNDECIDED|LEAVE)(?:\s+(\d{4}-\d{2}-\d{2}))?$/);if(!match)return false;await subEnsure();const rows=await wpMembers(phone);if(rows.length!==1){await sendWhatsAppSessionMessage(phone,name,'subscription_reply','Please contact admin to identify your membership before recording your preference.');return true;}const m=rows[0],month=wpNextMonth(dateKeyInZone());if(match[1]==='CONTINUE'){const plan=await subPlan(pool,m);if(plan.declared_end&&dateValueKey(plan.declared_end)<month+'-01'||plan.requested_end){await sendWhatsAppSessionMessage(phone,name,'subscription_reply','An exit date is already recorded. Please contact admin to extend or cancel it before renewal.');return true;}}if(match[1]==='LEAVE'&&!match[2]){await sendWhatsAppSessionMessage(phone,name,'subscription_reply','Please reply LEAVE YYYY-MM-DD with your intended last working date. Your seat remains reserved until admin closure.');return true;}const c=await pool.getConnection();try{await c.beginTransaction();await c.execute('SELECT member_id FROM members WHERE member_id=? FOR UPDATE',[m.member_id]);if(match[1]==='LEAVE'){const end=subDate(match[2],dateKeyInZone());if(!m.application_id)throw new Error('Contact admin to record your departure');await c.execute("INSERT INTO subscription_plans(application_id,requested_end,exit_state) VALUES (?,?,'Requested') ON DUPLICATE KEY UPDATE requested_end=VALUES(requested_end),exit_state='Requested'",[m.application_id,end]);}const response=match[1]==='CONTINUE'?'Confirmed':match[1]==='LEAVE'?'Not Renewing':'Undecided';await c.execute('INSERT INTO subscription_responses(member_id,bill_month,response) VALUES (?,?,?) ON DUPLICATE KEY UPDATE response=VALUES(response)',[m.member_id,month,response]);await c.commit();}catch(e){await c.rollback();await sendWhatsAppSessionMessage(phone,name,'subscription_reply',e.message);return true;}finally{c.release();}await sendWhatsAppSessionMessage(phone,name,'subscription_reply',match[1]==='LEAVE'?'Leaving request received. Admin will review it; your seat is not released yet.':match[1]==='CONTINUE'?'Renewal preference confirmed. Reply PAY to view payment options.':'Preference recorded. We will follow up.');if(match[1]==='CONTINUE'){const offer=await wpOffer(m,'fee',month);if(offer)await admissionDispatch(offer.event);}return true;}
let subRunning=false;
async function depositEndNotices(today){
  const [rows]=await pool.execute(`SELECT m.member_id,m.application_id,m.mobile_number,m.student_name,p.declared_end FROM members m JOIN subscription_plans p ON m.application_id COLLATE utf8mb4_unicode_ci=p.application_id COLLATE utf8mb4_unicode_ci WHERE p.declared_end<? AND m.membership_status NOT IN ('Left','Terminated') AND EXISTS(SELECT 1 FROM deposits d WHERE d.member_id COLLATE utf8mb4_unicode_ci=m.member_id COLLATE utf8mb4_unicode_ci AND d.deposit_received>COALESCE(d.refund_amount,0)+COALESCE(d.deduction_amount,0))`,[today]);
  for(const m of rows){const phone=whatsappPhoneE164(m.mobile_number);if(!phone||!whatsappRecipientAllowed(phone))continue;const [[contact]]=await pool.execute('SELECT consent_status FROM whatsapp_contacts WHERE phone_e164=?',[phone]);if(contact?.consent_status!=='Opted In')continue;const end=dateValueKey(m.declared_end);const info=await getMemberDepositData(m.member_id);if(info.deposit.depositStatus!=='Initiate Refund')continue;await admissionQueue(pool,`REFUND:${m.member_id}:${end}`,{phone,display_name:m.student_name},'refund_initiated',`Your declared membership end date ${end} has passed. Refundable deposit balance: ₹${wpMoney(info.deposit.availableBalance)}. Our accounts team will review closure and settlement. Reply STOP to opt out.`,m.member_id);}
}
async function subTick(){if(subRunning||restoreInProgress)return;subRunning=true;try{await subEnsure();await ensureAdmissionTables();const today=dateKeyInZone(),day=Number(today.slice(8)),settings=await admissionReminderSettings(),hour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:TZ,hour:'2-digit',hourCycle:'h23'}).format(new Date()));if(!settings.enabled||hour<settings.hour||hour>19)return;await depositEndNotices(today);if(day<await subSettings())return;const month=wpNextMonth(today);const [rows]=await pool.execute("SELECT * FROM members WHERE membership_status='Active' AND expiry_date>=? AND expiry_date<?",[today,month+'-01']);for(const m of rows){const phone=whatsappPhoneE164(m.mobile_number);if(!phone||!whatsappRecipientAllowed(phone))continue;const p=await subPlan(pool,m);if(p.requested_end||p.declared_end&&dateValueKey(p.declared_end)<month+'-01')continue;const [[r]]=await pool.execute('SELECT response FROM subscription_responses WHERE member_id=? AND bill_month=?',[m.member_id,month]);if(r?.response&& !['Pending','Undecided'].includes(r.response))continue;if(await wpBalance(pool,m,'fee',month)<=0.005)continue;const [[contact]]=await pool.execute('SELECT consent_status FROM whatsapp_contacts WHERE phone_e164=?',[phone]);if(contact?.consent_status!=='Opted In')continue;const id=`SUB:${m.member_id}:${month}:${today}`;await admissionQueue(pool,id,{phone,display_name:m.student_name},'subscription_confirmation',`Your subscription expires ${dateValueKey(m.expiry_date)}. Next month fee ₹${wpMoney(m.monthly_fee)}. Reply CONTINUE, UNDECIDED or LEAVE to declare your last date. Reply STOP to opt out.`,m.member_id);await admissionDispatch(id);}}catch(e){waLog('SUBSCRIPTION_SCHEDULER_FAILED',{error:waError(e)})}finally{subRunning=false;}}
async function subReceiptBulk(data){if(!data||!Array.isArray(data.receipts)||!data.memberId)throw new Error('Select member receipts');const ids=[...new Set(data.receipts)];if(ids.some(x=>typeof x!=='string'||!x||x.length>160))throw new Error('Invalid receipt selection');if(!ids.length||ids.length>30)throw new Error('Select 1–30 receipts');const results=[];for(const id of ids){try{const {receipt}=await getReceiptDetails(id);if(receipt.memberId!==data.memberId)throw new Error('Receipt member mismatch');const r=await a151SendReceipt(id);results.push({id,success:!!r.delivery?.success,status:r.delivery?.status||'Not sent',error:r.delivery?.error||''});}catch(e){results.push({id,success:false,status:e.message});}}return {success:true,results};}

async function refundNotify(options){
  try {
    const phone=whatsappPhoneE164(options.phone),event=options.eventKey;
    if(!phone)return {success:false,status:'Invalid mobile number'};
    if(!whatsappRecipientAllowed(phone))return {success:false,status:'Test recipient blocked'};
    await ensureWhatsAppTables();
    const [[contact]]=await pool.execute('SELECT consent_status,TIMESTAMPDIFF(SECOND,last_inbound_at,UTC_TIMESTAMP()) AS age FROM whatsapp_contacts WHERE phone_e164=?',[phone]);
    if(contact?.consent_status!=='Opted In')return {success:false,status:'No consent'};
    if(!WHATSAPP_ACCESS_TOKEN||!WHATSAPP_PHONE_NUMBER_ID)return {success:false,status:'WhatsApp credentials missing',error:'Configure WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID'};
    if(contact.age!=null&&Number(contact.age)>=0&&Number(contact.age)<23*3600+55*60)return await sendWhatsAppSessionMessage(phone,options.name,event,options.message);
    if(!WHATSAPP_TEMPLATE_SERVICE_UPDATE)return {success:false,status:'Template required',error:'Customer service window is closed. Ask the customer to message the centre or configure an approved WHATSAPP_TEMPLATE_SERVICE_UPDATE.'};
    return await sendWhatsAppNotification(options);
  }catch(e){return {success:false,status:'Failed',error:e.message};}
}
function refundVoucherUrl(voucher){const expires=String(Math.floor(Date.now()/1000)+30*86400),sig=crypto.createHmac('sha256',LINK_SIGNING_SECRET).update(`refund|${voucher}|${expires}`).digest('hex');const base=PUBLIC_BASE_URL&&!/github\.io/i.test(PUBLIC_BASE_URL)?PUBLIC_BASE_URL:'https://s9lghpnkdn.c39.airoapp.ai';return `${base}/refund-voucher?voucher=${encodeURIComponent(voucher)}&expires=${expires}&sig=${sig}`;}
async function refundVoucherGet(voucher){await subEnsure();const [[r]]=await pool.execute('SELECT v.*,t.seat_number AS ledger_seat FROM deposit_refund_vouchers v LEFT JOIN deposit_transactions t ON t.voucher_number=v.voucher_number WHERE v.voucher_number=?',[voucher]);if(r)return r;const [[fee]]=await pool.execute('SELECT * FROM fee_refunds WHERE voucher_number=?',[voucher]);if(!fee)throw new Error('Stored refund voucher not found');return fee;}

async function settlementData(c,id){
 const [[m]]=await c.execute('SELECT * FROM members WHERE member_id=?',[id]);if(!m)throw new Error('Member not found');
 const [[p]]=await c.execute('SELECT COALESCE(SUM(monthly_fee),0) collected FROM payments WHERE member_id=?',[id]);
 const [[r]]=await c.execute('SELECT COALESCE(SUM(amount),0) refunded FROM fee_refunds WHERE member_id=?',[id]);
 const [deps]=await c.execute('SELECT * FROM deposits WHERE member_id=?',[id]);const [ledger]=await c.execute('SELECT transaction_type AS transactionType,transaction_amount AS transactionAmount FROM deposit_transactions WHERE member_id=?',[id]);const d=calculateDepositSummary(deps,ledger);
 const [[t]]=await c.execute('SELECT * FROM refund_targets WHERE member_id=?',[id]);
 return {memberId:id,name:m.student_name,branch:m.branch_id,status:m.membership_status,feeCollected:Number(p.collected),feeRefunded:Number(r.refunded),feeAvailable:Math.max(0,Number(p.collected)-Number(r.refunded)),depositBalance:d.availableBalance,depositRefunded:d.refundedAmount,feePending:t?Math.max(0,Number(t.fee_target)-Number(r.refunded)):0,depositPending:t?Math.min(d.availableBalance,Math.max(0,Number(t.deposit_target)-d.refundedAmount)):d.availableBalance,planned:!!t,reason:t?.reason||''};
}
function refundAmount(value,max){const n=Number(value);if(!Number.isFinite(n)||n<0||Math.abs(n*100-Math.round(n*100))>0.00001||n>max+0.00001)throw new Error('Invalid refund amount or exceeds available balance');return n;}
async function settlementPlan(data){await subEnsure();const id=cleanText(data.memberId,100),c=await pool.getConnection();try{await c.beginTransaction();await c.execute('SELECT member_id FROM members WHERE member_id=? FOR UPDATE',[id]);const x=await settlementData(c,id),fee=refundAmount(data.fee,x.feeAvailable),dep=refundAmount(data.deposit,x.depositBalance),reason=cleanText(data.reason,1500);if(!reason)throw new Error('Settlement reason required');await c.execute('INSERT INTO refund_targets(member_id,fee_target,deposit_target,reason) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE fee_target=VALUES(fee_target),deposit_target=VALUES(deposit_target),reason=VALUES(reason)',[id,fee+x.feeRefunded,dep+x.depositRefunded,reason]);await c.commit();return {success:true};}catch(e){await c.rollback();throw e}finally{c.release();}}
async function feeRefundRecord(data){await subEnsure();const id=cleanText(data.memberId,100),date=parseDate(data.transactionDate),mode=cleanText(data.paymentMode,20),receiver=cleanText(data.receiverName,200),upi=cleanText(data.receiverUpi,160),sender=cleanText(data.senderUpi,160),reference=cleanText(data.referenceNumber,160),remarks=cleanText(data.remarks,1500);if(!date||date>dateKeyInZone()||!['UPI','Cash'].includes(mode)||!receiver||!remarks||data.paidConfirmed!==true)throw new Error('Complete refund details and confirm actual payment');if(mode==='UPI'&&(!/^[^\s@]+@[^\s@]+$/.test(upi)||!/^[^\s@]+@[^\s@]+$/.test(sender)||!reference))throw new Error('Sender and receiver UPI IDs and transaction reference required');const c=await pool.getConnection();let voucher,m,details;try{await c.beginTransaction();[[m]]=await c.execute('SELECT * FROM members WHERE member_id=? FOR UPDATE',[id]);if(!m||!['Left','Terminated'].includes(m.membership_status))throw new Error('Close subscription before refund');const x=await settlementData(c,id),amount=refundAmount(data.amount,Math.min(x.feeAvailable,x.feePending));if(amount<=0)throw new Error('No approved fee refund balance');if(mode==='UPI'){const [[dup]]=await c.execute('SELECT COUNT(*) n FROM deposit_refund_vouchers WHERE upi_reference=?',[reference.toUpperCase()]);if(dup.n)throw new Error('UPI refund reference already used');}voucher='MFR-'+m.branch_id+'-'+cleanText(data.requestId,36);if(!/^[a-f0-9-]{36}$/i.test(String(data.requestId||'')))throw new Error('Missing refund request identifier');if(mode==='UPI')await c.execute('INSERT INTO refund_used_references(reference_key,voucher_number) VALUES (?,?)',[reference.toUpperCase(),voucher]);details={kind:'fee',voucher,memberId:id,student:m.student_name,branch:m.branch_name,seat:m.seat_number,date,mode,receiver,upi:mode==='UPI'?upi:'',senderUpi:mode==='UPI'?sender:'',reference:mode==='UPI'?reference:voucher,originalFee:x.feeCollected,previouslyRefunded:x.feeRefunded,amount,balanceBefore:x.feeAvailable,balanceAfter:x.feeAvailable-amount,remarks};await c.execute('INSERT INTO fee_refunds(voucher_number,member_id,branch_id,refund_date,amount,mode,upi_reference,details) VALUES (?,?,?,?,?,?,?,?)',[voucher,id,m.branch_id,date,amount,mode,mode==='UPI'?reference.toUpperCase():null,JSON.stringify(details)]);await c.execute("INSERT INTO audit_logs(log_id,date_and_time,branch_id,action,module,record_id,description,user) VALUES (?,UTC_TIMESTAMP(),?,'Processed','Membership Fee Refund',?,?,'Staff')",[createBusinessId('LOG',m.branch_id),m.branch_id,voucher,`Membership fee refund ₹${details.amount} for ${id}`]);await c.commit();}catch(e){await c.rollback();throw e}finally{c.release();}return {success:true,voucherNumber:voucher,delivery:await refundNotify({phone:m.mobile_number,name:m.student_name,eventKey:'deposit_closed',message:`Membership fee refund of ₹${wpMoney(details.amount)} recorded. Voucher: ${refundVoucherUrl(voucher)}`,reference:voucher})};}
async function settlementList(branch){await subEnsure();const [members]=await pool.execute("SELECT member_id FROM members WHERE branch_id=? AND membership_status IN ('Left','Terminated')",[branch]);const rows=[];for(const m of members)rows.push(await settlementData(pool,m.member_id));const [fees]=await pool.execute('SELECT voucher_number,details FROM fee_refunds WHERE branch_id=? ORDER BY refund_date DESC',[branch]);const depositVouchers=[];for(const m of members){const [ds]=await pool.execute('SELECT details FROM deposit_refund_vouchers WHERE member_id=? ORDER BY created_at DESC',[m.member_id]);depositVouchers.push(...ds.map(r=>typeof r.details==='string'?JSON.parse(r.details):r.details));}return {success:true,rows,fees:fees.map(r=>typeof r.details==='string'?JSON.parse(r.details):r.details),depositVouchers};}

// v1.16.1: paid daily visits; one request per phone/branch/day, no monthly seat reservation.
function dwIncomeSource(){return `SELECT p.branch_id COLLATE utf8mb4_unicode_ci branchId,b.branch_name COLLATE utf8mb4_unicode_ci branchName,p.payment_date paymentDate,p.visit_date visitDate,p.receipt_number COLLATE utf8mb4_unicode_ci receiptNumber,p.application_id COLLATE utf8mb4_unicode_ci applicationId,COALESCE(d.student_name COLLATE utf8mb4_unicode_ci,p.display_name COLLATE utf8mb4_unicode_ci) studentName,d.seat_number seatNumber,p.mode COLLATE utf8mb4_unicode_ci paymentMode,75 dailyFee,IF(p.status='Completed',1,0) approvedVisit FROM wa_daily_payments p LEFT JOIN branches b ON b.branch_id COLLATE utf8mb4_unicode_ci=p.branch_id LEFT JOIN daily_walk_ins d ON d.daily_application_id COLLATE utf8mb4_unicode_ci=p.application_id WHERE p.receipt_number IS NOT NULL UNION ALL SELECT d.branch_id COLLATE utf8mb4_unicode_ci,d.branch_name COLLATE utf8mb4_unicode_ci,d.visit_date,d.visit_date,d.daily_application_id COLLATE utf8mb4_unicode_ci,d.daily_application_id COLLATE utf8mb4_unicode_ci,d.student_name COLLATE utf8mb4_unicode_ci,d.seat_number,NULL,d.daily_fee,1 FROM daily_walk_ins d WHERE d.status='Approved' AND NOT EXISTS(SELECT 1 FROM wa_daily_payments p WHERE p.application_id=d.daily_application_id COLLATE utf8mb4_unicode_ci)`;}
const DAILY_FORM_LINK='https://prasath09.github.io/studyhall/daily';
function dwToken(r){return crypto.createHmac('sha256',LINK_SIGNING_SECRET).update('daily-form|'+r.request_id+'|'+r.phone).digest('hex');}
function dwLink(r){return DAILY_FORM_LINK+'?branchId='+encodeURIComponent(r.branch_id)+'#daily='+encodeURIComponent(r.request_id)+'.'+dwToken(r);}
function dwReceipt(r){const exp=String(Math.floor(Date.now()/1000)+30*86400);const sig=crypto.createHmac('sha256',LINK_SIGNING_SECRET).update('daily-receipt|'+r.request_id+'|'+exp).digest('hex');return `${PUBLIC_BASE_URL&&!/github\.io/i.test(PUBLIC_BASE_URL)?PUBLIC_BASE_URL:'https://s9lghpnkdn.c39.airoapp.ai'}/daily-receipt?id=${encodeURIComponent(r.request_id)}&expires=${exp}&sig=${sig}`;}
async function dwSendForm(r){const result=await refundNotify({phone:r.phone,name:r.display_name,eventKey:'daily_payment_verified',message:`Your daily walk-in payment of ₹75 has been verified. Complete registration: ${dwLink(r)} . No additional payment required. Receipt: ${dwReceipt(r)}`,reference:r.request_id});await pool.execute('UPDATE wa_daily_payments SET delivery_status=? WHERE request_id=?',[result.status||'Unknown',r.request_id]);return result;}
async function dwStart(phone,name,branch){await ensureAdmissionTables();const day=dateKeyInZone();const id=createBusinessId('WDP',branch.branchId);await pool.execute("INSERT IGNORE INTO wa_daily_payments(request_id,phone,display_name,branch_id,visit_date,status) VALUES (?,?,?,?,?,'Offered')",[id,phone,name,branch.branchId,day]);const [[r]]=await pool.execute('SELECT * FROM wa_daily_payments WHERE phone=? AND branch_id=? AND visit_date=?',[phone,branch.branchId,day]);if(r.status==='Approved')return dwSendForm(r);if(['UPI Review','Cash Review','Submitted','Completed','Rejected after payment'].includes(r.status))return sendWhatsAppSessionMessage(phone,name,'daily_existing','Your daily request is '+r.status+'. Please contact the branch if you need assistance. Do not pay again.');const text=`${branch.branchName}\nDaily walk-in fee ₹75. No deposit. Select payment mode to receive WhatsApp payment and registration updates. Reply STOP to opt out.`;return sendWhatsAppSessionMessage(phone,name,'daily_offer',text,{type:'button',body:{text},action:{buttons:[{type:'reply',reply:{id:'DW:UPI:'+r.request_id,title:'Pay by UPI'}},{type:'reply',reply:{id:'DW:CASH:'+r.request_id,title:'Pay by Cash'}}]}});}
async function dwInbound(phone,name,message,interactiveId){if(interactiveId.startsWith('DW:')){const [,mode,id]=interactiveId.split(':');const [[r]]=await pool.execute('SELECT * FROM wa_daily_payments WHERE request_id=? AND phone=?',[id,phone]);if(!r||dateValueKey(r.visit_date)!==dateKeyInZone()||!['UPI','CASH'].includes(mode)||!['Offered','Awaiting UPI','Rejected'].includes(r.status)){await sendWhatsAppSessionMessage(phone,name,'daily_stale','This daily payment option is no longer active. Do not pay again. Contact the branch.');return true;}const [[contact]]=await pool.execute('SELECT consent_status FROM whatsapp_contacts WHERE phone_e164=?',[phone]);if(contact?.consent_status==='Opted Out'){await sendWhatsAppSessionMessage(phone,name,'daily_optout','You have opted out. Contact the branch for payment assistance.');return true;}await saveWhatsAppConsent(phone,name,r.branch_id,'Daily walk-in payment option requested');const [u]=await pool.execute("UPDATE wa_daily_payments SET mode=?,status=?,mime=NULL,encrypted_file=NULL,reason=NULL WHERE request_id=? AND status IN ('Offered','Awaiting UPI','Rejected')",[mode==='UPI'?'UPI':'Cash',mode==='UPI'?'Awaiting UPI':'Cash Review',id]);if(!u.affectedRows){await sendWhatsAppSessionMessage(phone,name,'daily_stale','Request already updated. Please do not pay again.');return true;}await saveWhatsAppSession(phone,name,r.branch_id,mode==='UPI'?'DW:'+id:'Idle');await sendWhatsAppSessionMessage(phone,name,'daily_mode',mode==='UPI'?`Pay ₹75 to UPI ${ADMISSION_UPI}. Upload your payment screenshot here. Do not pay twice.`:'Cash request received for ₹75. Kindly wait for accounts admin approval. Your form will be sent after verification.');return true;}if(!message.mediaId)return false;const [[s]]=await pool.execute('SELECT conversation_state FROM whatsapp_sessions WHERE phone_e164=? AND expires_at>UTC_TIMESTAMP()',[phone]);if(!s?.conversation_state?.startsWith('DW:'))return false;const id=s.conversation_state.slice(3);try{const file=await admissionMedia(message.mediaId);const [u]=await pool.execute("UPDATE wa_daily_payments SET status='UPI Review',mime=?,encrypted_file=? WHERE request_id=? AND phone=? AND status='Awaiting UPI'",[file.mime,file.encrypted,id,phone]);if(!u.affectedRows)throw new Error('No pending daily payment');await saveWhatsAppSession(phone,name,null,'Idle');await sendWhatsAppSessionMessage(phone,name,'daily_proof_received','Payment screenshot received. Accounts will verify the actual bank credit. Please do not pay again.');}catch(e){await sendWhatsAppSessionMessage(phone,name,'daily_proof_error','Unable to accept screenshot. Send a clear image or PDF under 5 MB or contact the branch.');}return true;}
async function dwContext(value,c=pool,lock=false){const [id,sig,...rest]=String(value||'').split('.');if(rest.length||!id||! /^[a-f0-9]{64}$/.test(sig||''))throw new Error('Invalid daily registration reference');const [[r]]=await c.execute('SELECT * FROM wa_daily_payments WHERE request_id=?'+(lock?' FOR UPDATE':''),[id]);if(!r||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(dwToken(r)))||r.status!=='Approved'||r.application_id)throw new Error('Daily registration link is invalid or already used. Contact the branch.');return r;}
async function dwReview(data){await ensureAdmissionTables();const c=await pool.getConnection();let r;try{await c.beginTransaction();[[r]]=await c.execute('SELECT * FROM wa_daily_payments WHERE request_id=? FOR UPDATE',[data.id]);if(!r||!['UPI Review','Cash Review'].includes(r.status))throw new Error('Request no longer awaiting review');if(data.reject===true){const reason=cleanText(data.reason,1000);if(!reason)throw new Error('Rejection reason required');await c.execute("UPDATE wa_daily_payments SET status='Rejected',reason=? WHERE request_id=?",[reason,r.request_id]);await c.commit();return {success:true,delivery:await refundNotify({phone:r.phone,name:r.display_name,eventKey:'daily_payment_rejected',message:'Daily payment could not be verified: '+reason+'. Contact the branch before paying again.',reference:r.request_id})};}const date=parseDate(data.paymentDate),ref=wpRef(data.reference);if(data.verified!==true||Number(data.amount)!==75||!date||date>dateKeyInZone())throw new Error('Verify actual ₹75 payment and enter valid date');if(r.mode==='UPI'){if(!ref)throw new Error('Bank UTR required');const [[dup]]=await c.execute("SELECT COUNT(*) n FROM payments WHERE UPPER(REPLACE(reference_number,' ',''))=?",[ref]);if(dup.n)throw new Error('UTR already used');await c.execute('INSERT INTO wa_payment_utrs(utr,request_id) VALUES (?,?)',[ref,r.request_id]);}await c.execute("UPDATE wa_daily_payments SET status='Approved',payment_date=?,reference_number=?,receipt_number=? WHERE request_id=?",[date,r.mode==='UPI'?ref:'CASH-'+r.request_id,'DRC-'+r.request_id,r.request_id]);await c.commit();}catch(e){await c.rollback();throw e;}finally{c.release();}return {success:true,delivery:await dwSendForm(r),link:dwLink(r)};}
async function dwApplications(branch){await ensureAdmissionTables();const [rows]=await pool.execute("SELECT d.*,(SELECT p.request_id FROM wa_daily_payments p WHERE p.application_id COLLATE utf8mb4_unicode_ci=d.daily_application_id COLLATE utf8mb4_unicode_ci LIMIT 1) paid_request FROM daily_walk_ins d WHERE d.branch_id=? AND d.status='Pending' ORDER BY d.submitted_date DESC",[branch]);return {success:true,applications:rows.map(r=>({applicationId:r.daily_application_id,studentName:r.student_name,mobileNumber:r.mobile_number,visitDate:dateValueKey(r.visit_date),dailyFee:Number(r.daily_fee),aadhaarNumber:'••••'+String(r.aadhaar_number||'').slice(-4),aadhaarDocumentUrl:r.aadhaar_document_url,verifiedPayment:!!r.paid_request}))};}
async function dwApplicationReview(data){await ensureAdmissionTables();const c=await pool.getConnection();let r,p;try{await c.beginTransaction();[[r]]=await c.execute('SELECT * FROM daily_walk_ins WHERE daily_application_id=? FOR UPDATE',[data.applicationId]);if(!r||r.status!=='Pending')throw new Error('Daily application no longer pending');[[p]]=await c.execute('SELECT * FROM wa_daily_payments WHERE application_id=? FOR UPDATE',[r.daily_application_id]);if(!['Approved','Rejected'].includes(data.decision))throw new Error('Invalid decision');const seat=Number(data.seatNumber);if(data.decision==='Approved'){if(!p&&data.paidConfirmed!==true)throw new Error('Confirm manual walk-in fee collected');const [[s]]=await c.execute('SELECT seat_number,status FROM seats WHERE branch_id=? AND seat_number=? FOR UPDATE',[r.branch_id,seat]);if(!Number.isInteger(seat)||seat<1||!s||String(s.status).toLowerCase()!=='available')throw new Error('Select an available seat');const [[used]]=await c.execute("SELECT COUNT(*) n FROM daily_walk_ins WHERE branch_id=? AND visit_date=? AND seat_number=? AND status='Approved'",[r.branch_id,dateValueKey(r.visit_date),seat]);if(used.n)throw new Error('Seat already allocated to a daily visitor');}await c.execute('UPDATE daily_walk_ins SET status=?,seat_number=?,reviewed_date=UTC_TIMESTAMP(),admin_remarks=? WHERE daily_application_id=?',[data.decision,data.decision==='Approved'?seat:null,cleanText(data.remarks,1500),r.daily_application_id]);if(p)await c.execute('UPDATE wa_daily_payments SET status=? WHERE request_id=?',[data.decision==='Approved'?'Completed':'Rejected after payment',p.request_id]);await c.commit();}catch(e){await c.rollback();throw e;}finally{c.release();}const delivery=await refundNotify({phone:r.mobile_number,name:r.student_name,eventKey:'daily_entry_review',message:data.decision==='Approved'?`Daily entry confirmed. Branch ${r.branch_name}; seat ${data.seatNumber}; fee ₹${r.daily_fee}. ${p?'Receipt: '+dwReceipt(p):''}`:'Daily entry not approved. Please contact the branch regarding your payment.',reference:r.daily_application_id});return {success:true,message:'Daily application '+data.decision+'. WhatsApp: '+delivery.status};}

const rpcHandlers = {
 async waInboxList(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().inbox(args[0]||{});},
 async waInboxRead(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().markRead(args[0]||{});},
 async waInboxManage(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().manage(args[0]||{});},
 async waInboxMember(args,req){wpAdmin(req);return waAdminWorkspace().memberContext(args[0]);},
 async waInboxPause(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().pause(args[0]||{});},
 async waEnquiryList(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().enquiries(args[0]||{});},
 async waEnquiryUpdate(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().updateEnquiry(args[0]||{});},
 async waEnquiryCreate(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().createEnquiry(args[0]||{});},
 async waQuickReplies(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().quickReplies();},
 async waQuickReplySave(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().saveQuickReply(args[0]||{});},
 async waWorkspaceSummary(args,req){wpAdmin(req);await ensureWhatsAppTables();return waAdminWorkspace().summary(args[0]);},
 async waWorkspaceSettings(args,req){wpAdmin(req);await ensureAdmissionTables();return {success:true,backgroundJobs,whatsappWebhooksEnabled,mode:stagingMode,documents:await admissionReminderSettings()};},
 async waOpsList(args,req){wpAdmin(req);await ensureWhatsAppTables();await ensureAdmissionTables();return waOps().list(cleanText(args[0],160));},
 async waOpsAction(args,req){wpAdmin(req);return waOps().waitAction(args[0]||{});},
 async waOpsReport(args,req){wpAdmin(req);await ensureWhatsAppTables();return waOps().report(cleanText(args[0],160));},
 async msAdminList(args,req){wpAdmin(req);return msAdminList(args[0]);},
 async msAdminFile(args,req){wpAdmin(req);return msAdminFile(args[0]);},
 async msReview(args,req){wpAdmin(req);await ensureAdmissionTables();return msReview(args[0]);},
 async dwList(args,req){wpAdmin(req);await ensureAdmissionTables();const [rows]=await pool.execute('SELECT request_id,phone,display_name,branch_id,visit_date,status,mode,mime,receipt_number,reference_number,payment_date,delivery_status,application_id,reason FROM wa_daily_payments WHERE branch_id=? ORDER BY visit_date DESC,request_id DESC',[args[0]]);return {success:true,rows};},
 async dwFile(args,req){wpAdmin(req);const [[r]]=await pool.execute('SELECT mime,encrypted_file FROM wa_daily_payments WHERE request_id=?',[args[0]]);if(!r?.encrypted_file)throw new Error('Screenshot unavailable');return {success:true,mime:r.mime,base64:admissionFileDecrypt(r.encrypted_file).toString('base64')};},
 async dwReview(args,req){wpAdmin(req);return dwReview(args[0]);},
 async dwResend(args,req){wpAdmin(req);const [[r]]=await pool.execute("SELECT * FROM wa_daily_payments WHERE request_id=? AND status='Approved'",[args[0]]);if(!r)throw new Error('No approved unused form');return {success:true,link:dwLink(r),delivery:await dwSendForm(r)};},
 async dwReceipt(args,req){wpAdmin(req);const [[r]]=await pool.execute('SELECT * FROM wa_daily_payments WHERE request_id=? AND receipt_number IS NOT NULL',[args[0]]);if(!r)throw new Error('No verified receipt');return {success:true,url:dwReceipt(r)};},
 async dwPublic(args){await ensureAdmissionTables();const r=await dwContext(args[0]);return {success:true,branchId:r.branch_id,mobile:r.phone.slice(-10),visitDate:dateValueKey(r.visit_date)};},
 async getPendingDailyWalkIns(args,req){wpAdmin(req);return dwApplications(args[0]);},
 async reviewDailyWalkIn(args,req){wpAdmin(req);return dwApplicationReview(args[0]);},

 async settlementData(args,req){wpAdmin(req);await subEnsure();return {success:true,...await settlementData(pool,args[0])};},
 async settlementPlan(args,req){wpAdmin(req);return settlementPlan(args[0]);},
 async settlementList(args,req){wpAdmin(req);return settlementList(args[0]);},
 async feeRefundRecord(args,req){wpAdmin(req);return feeRefundRecord(args[0]);},
 async refundProof(args,req){wpAdmin(req);await subEnsure();const [[r]]=await pool.execute('SELECT mime,encrypted_file FROM deposit_refund_proofs WHERE voucher_number=?',[args[0]]);if(!r)throw new Error('No refund screenshot stored');return {success:true,mime:r.mime,base64:admissionFileDecrypt(r.encrypted_file).toString('base64')};},
 async refundVoucher(args,req){wpAdmin(req);const r=await refundVoucherGet(args[0]);const d=typeof r.details==='string'?JSON.parse(r.details):r.details;return {success:true,url:refundVoucherUrl(args[0]),voucher:{...d,seat:d.seat??r.ledger_seat,amountInWords:amountInWords(d.amount)}};},
 async refundSend(args,req){wpAdmin(req);const r=await refundVoucherGet(args[0]);const [[m]]=await pool.execute('SELECT * FROM members WHERE member_id=?',[r.member_id]);if(!m)throw new Error('Member not found');const d=typeof r.details==='string'?JSON.parse(r.details):r.details;const delivery=await refundNotify({phone:m.mobile_number,name:m.student_name,eventKey:'deposit_closed',message:`${d.kind==='fee'?'Membership fee':'Deposit'} refund of ₹${wpMoney(d.amount)} recorded via ${d.mode}. Voucher: ${refundVoucherUrl(r.voucher_number)}`,reference:r.voucher_number});return {success:true,delivery};},
 async subList(args,req){wpAdmin(req);return subList(args[0],args[1]);},
 async subEdit(args,req){wpAdmin(req);return subEdit(args[0]);},
 async subClose(args,req){wpAdmin(req);return subClose(args[0]);},
 async subSettings(args,req){wpAdmin(req);const n=Number(args[0]);if(!Number.isInteger(n)||n<1||n>28)throw new Error('Day must be 1–28');await pool.execute("INSERT INTO app_settings(setting,value) VALUES ('Subscription Confirmation Day',?) ON DUPLICATE KEY UPDATE value=VALUES(value)",[String(n)]);return {success:true};},
 async subReceiptBulk(args,req){wpAdmin(req);return subReceiptBulk(args[0]);},

  async sendExistingReceiptWhatsApp(args,req){wpAdmin(req);return a151SendReceipt(args[0]);},
  async wpList(args,req){wpAdmin(req);return wpList(args[0]);},
  async wpFile(args,req){wpAdmin(req);return wpFile(args[0]);},
  async wpReview(args,req){wpAdmin(req);return wpReview(args[0]);},
  async wpResend(args,req){wpAdmin(req);const [[r]]=await pool.execute("SELECT * FROM wa_member_payments WHERE id=? AND status='Approved'",[args[0]]);if(!r)throw new Error("Approved payment not found");const [[m]]=await pool.execute("SELECT * FROM members WHERE member_id=?",[r.member_id]);if(!m||whatsappPhoneE164(m.mobile_number)!==r.phone)throw new Error("Member phone changed");const event=`WP:${r.id}:${crypto.randomUUID()}`;await admissionQueue(pool,event,{phone:r.phone,display_name:m.student_name},"member_receipt_resend",`Payment receipt ${r.receipt_number}: ${wpReceiptUrl(r.receipt_number)}`,r.id);return {success:true,delivery:await admissionDispatch(event)};},
  async getWaAdmissions(args){return admissionGet(args[0]);},
  async adjustWaPaymentTarget(args){return admissionAdjustTarget(args[0]);},
  async saveWaReminderSettings(args){return saveAdmissionReminderSettings(args[0]);},
  async approveWaAdmission(args){return admissionApprove(args[0]);},
  async decideWaAdmission(args){return admissionDecision(args[0]);},
  async reviewWaReceipt(args){return admissionReviewReceipt(args[0]);},
  async reholdWaSeat(args){return admissionRehold(args[0]);},
  async resendWaAdmission(args){return admissionResend(args[0]);},
  async getWaRegistrationContext(args){return admissionPublicContext(args[0]);},
  async getWaStudentDocuments(args){return admissionDocs(args[0]);},
  async reviewWaStudentDocument(args){return admissionReviewDoc(args[0]);},
  async manageWaStudentDocument(args){return admissionDocumentAction(args[0]);},
  async getWaDocumentFile(args){return admissionReadFile(args[0]);},
  async getWaDocumentContext(args){return admissionPublicDocs(args[0]);},
  async uploadWaDocument(args){return admissionUploadDoc(args[0]);},
  async getDashboardInitialData() {
    return { success: true, organisationName: ORG_NAME, branches: await getActiveBranches() };
  },
  async getDashboardData(args) { return getDashboardData(args[0]); },
  async getReportsData(args) { return getReportsData(args[0], args[1]); },
  async getWhatsAppCenterData() { return getWhatsAppCenterData(); },
  async waManualChatHistory(args) { return waManualChatHistory(args[0]); },
  async waManualChatReply(args) { return waManualChatReply(args[0]); },
  async waEndManualChat(args) { return waEndManualChat(args[0]); },
  async waManualChatMedia(args) { return waManualChatMedia(args[0]); },
  async sendFeeReminderWhatsApp(args) { return sendFeeReminderWhatsApp(args[0]); },
  async sendQueuedFeeReminderWhatsApp(args) { return sendQueuedFeeReminderWhatsApp(args[0]); },
  async sendRenewalIntentWhatsApp(args) { return sendRenewalIntentWhatsApp(args[0]); },
  async getLegacyReportsData(args) { return getLegacyReportsData(args[0], args[1]); },
  async getPendingRegistrations(args) { return getPendingRegistrations(args[0]); },
  async createManualRegistration(args) { return createManualRegistration(args[0]); },
  async validateSeatAvailability(args) { return validateSeatAvailability(args[0], args[1]); },
  async approveRegistration(args) { return approveRegistration(args[0]); },
  async rejectRegistration(args) { return rejectRegistration(args[0]); },
  async getMembers(args) { return getMembers(args[0], args[1], args[2]); },
  async changeMemberStatus(args) { return changeMemberStatus(args[0]); },
  async getMemberEditTransferData(args) { return getMemberEditTransferData(args[0]); },
  async updateMemberDetails(args) { return updateMemberDetails(args[0]); },
  async getAvailableSeats(args) { return getAvailableSeats(args[0]); },
  async transferMemberSeat(args) { return transferMemberSeat(args[0]); },
  async getPaymentModuleData(args) { return getPaymentModuleData(args[0], args[1], args[2], args[3]); },
  async getMemberRenewalData(args) { return getMemberRenewalData(args[0], args[1]); },
  async getSubscriptionRenewalIntents(args) { return getSubscriptionRenewalIntents(args[0], args[1]); },
  async saveSubscriptionRenewalIntent(args) { return saveSubscriptionRenewalIntent(args[0]); },
  async getDueExpiryData(args) { return getDueExpiryData(args[0]); },
  async saveExpirySettings(args) { return saveExpirySettings(args[0]); },
  async generateFeeReminderQueue(args) { return generateFeeReminderQueue(args[0]); },
  async getFeeReminders(args) { return getFeeReminders(args[0], args[1]); },
  async updateFeeReminderStatus(args) { return updateFeeReminderStatus(args[0]); },
  async getExpenseManagementData(args) { return getExpenseManagementData(args[0], args[1]); },
  async saveExpense(args) { return saveExpense(args[0]); },
  async cancelExpense(args) { return cancelExpense(args[0], args[1]); },
  async createDataBackup(args) { return createDataBackup(args[0]); },
  async getBackupHistory() { return getBackupHistory(); },
  async restoreDataBackup(args) { return restoreDataBackup(args[0], args[1], args[2]); },
  async renewMembership(args) { return renewMembership(args[0]); },
  async getMemberPaymentHistory(args) { return getMemberPaymentHistory(args[0]); },
  async wfGetPaymentReceiptQueueJson(args) { return getPaymentReceiptQueue(args[0]); },
  async reviewPaymentReceipt(args) { return reviewPaymentReceipt(args[0]); },
  async deletePaymentReceiptUpload(args) { return deletePaymentReceiptUpload(args[0], args[1]); },
  async getDepositManagementData(args) { return getDepositManagementData(args[0], args[1]); },
  async getMemberDepositData(args) { return getMemberDepositData(args[0]); },
  async getMemberDepositHistory(args) { return getMemberDepositHistory(args[0]); },
  async lookupDepositCollectionBySeat(args) { return lookupDepositCollectionBySeat(args[0], args[1]); },
  async collectMemberDeposit(args) { return collectMemberDeposit(args[0]); },
  async processDepositTransaction(args,req) { wpAdmin(req);return processDepositTransaction(args[0]); },
  async getReceiptDetails(args) { return getReceiptDetails(args[0]); },
  async getRegistrationFormData() {
    return { success: true, organisationName: ORG_NAME, branches: await getActiveBranches() };
  },
  async submitStudentRegistration(args, req) { return submitRegistration(args[0], requestBaseUrl(req)); },
  async getDailyWalkInFormData() {
    const branches = await getActiveBranches();
    return { success: true, organisationName: ORG_NAME, dailyFee: DAILY_FEE,
      branches: branches.map(({ branchId, branchName, city }) => ({ branchId, branchName, city })) };
  },
  async submitDailyWalkIn(args, req) { return submitDailyWalkIn(args[0], requestBaseUrl(req)); },
  async getPaymentUploadFormData() { return formDataForPaymentUpload(); },
  async lookupPaymentUploadMember(args) { return lookupMemberBySeat(args[0], args[1]); },
  async submitPublicPaymentReceipt(args, req) { return submitPublicPaymentReceipt(args[0], requestBaseUrl(req)); },
  async getStudentApplicationDetails(args) { return getStudentApplicationDetails(args[0]); },
  async getDailyWalkInReport(args) { return getDailyWalkInReport(args[0], args[1]); }
};

// Explicit public assets only; staff dashboard is not served here.
for (const asset of ['register.html','daily.html','documents.html','payment-upload.html','api-client.js','api-config.js']) {
  app.get('/'+asset, (_req,res)=>{res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');res.sendFile(path.join(__dirname,'public-forms',asset));});
}
// GoDaddy's platform health monitor checks the application root path.
app.get('/', (_req, res) => {
  res.status(200).json({ ok: true, service: 'studyhall-api', status: 'running' });
});

app.get('/api/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  await ensureAdmissionTables();
  res.json({ ok: true, service: 'studyhall-api', database: 'connected', version: '1.17.0-rc.3', instance: WA_INSTANCE, startedAt: WA_STARTED, admissionSchema: 'ready', staffKeyRequired: true, keylessTestMode: false, staffAuthRequired:true, backgroundJobs, whatsappWebhooksEnabled });
}));


app.get('/refund-voucher',asyncRoute(async(req,res)=>{const v=cleanText(req.query.voucher,160),e=String(req.query.expires||''),sig=String(req.query.sig||'');const expected=crypto.createHmac('sha256',LINK_SIGNING_SECRET).update(`refund|${v}|${e}`).digest('hex');if(!/^\d{10}$/.test(e)||Number(e)<Date.now()/1000||! /^[a-f0-9]{64}$/.test(sig)||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(expected)))return res.sendStatus(403);const r=await refundVoucherGet(v),d=typeof r.details==='string'?JSON.parse(r.details):r.details;const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const rows=[['Voucher',v],['Branch',d.branch],['Student',d.student],['Seat',d.seat??r.ledger_seat??'Not recorded'],['Member ID',d.memberId],['Date',d.date],['Mode',d.mode],['Receiver',d.receiver],['Reference',d.reference],['Sender UPI',d.senderUpi||'-'],['Receiver UPI',d.upi||'-'],['Balance before refund','₹'+wpMoney(d.balanceBefore)],['Refund paid','₹'+wpMoney(d.amount)],['Amount in words',amountInWords(d.amount)],[d.kind==='fee'?'Membership fee retained':'Remaining balance','₹'+wpMoney(d.balanceAfter)],['Remarks',d.remarks]];res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');res.type('html').send(`<!doctype html><meta charset="utf-8"><title>${d.kind==='fee'?'Membership fee refund voucher':'Deposit refund voucher'}</title><style>body{font:16px Arial;max-width:650px;margin:30px auto;padding:20px}td{padding:10px;border-bottom:1px solid #ddd}@media print{button{display:none}}</style><h1>Wayforward Study Centre</h1><h2>${d.kind==='fee'?'Membership fee refund voucher':d.mode==='Cash'?'Cash refund voucher':'Deposit refund voucher'}</h2><table>${rows.map(([k,x])=>`<tr><td>${esc(k)}</td><td>${esc(x)}</td></tr>`).join('')}</table><p>Receiver signature __________________</p><p>Authorized signature __________________</p><button onclick="window.print()">Print / Save as PDF</button>`);}));
app.get('/daily-receipt',asyncRoute(async(req,res)=>{const id=String(req.query.id||''),exp=String(req.query.expires||''),sig=String(req.query.sig||'');const expected=crypto.createHmac('sha256',LINK_SIGNING_SECRET).update('daily-receipt|'+id+'|'+exp).digest('hex');if(!/^\d{10}$/.test(exp)||Number(exp)<Date.now()/1000||! /^[a-f0-9]{64}$/.test(sig)||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(expected)))return res.sendStatus(403);const [[r]]=await pool.execute('SELECT * FROM wa_daily_payments WHERE request_id=? AND receipt_number IS NOT NULL',[id]);if(!r)return res.sendStatus(404);const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const rows=[['Receipt',r.receipt_number],['Branch',r.branch_id],['Visit date',dateValueKey(r.visit_date)],['Payment date',dateValueKey(r.payment_date)],['Customer',r.display_name],['Mode',r.mode],['Reference',r.reference_number],['Daily walk-in fee','₹75'],['Deposit','₹0'],['Total received','₹75']];res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Daily walk-in receipt</title><style>body{font:16px Arial;max-width:640px;margin:30px auto;padding:16px}td{padding:10px;border-bottom:1px solid #ddd}@media print{button{display:none}}</style><h1>Wayforward Study Centre</h1><h2>Daily Walk-in Payment Receipt</h2><table>${rows.map(([k,v])=>`<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table><button onclick="window.print()">Print / Save as PDF</button>`);}));
app.get('/wa-receipt',asyncRoute(async(req,res)=>{
 const receipt=cleanText(req.query.receipt,160),expires=String(req.query.expires||''),sig=String(req.query.sig||'');
 const expected=crypto.createHmac('sha256',LINK_SIGNING_SECRET).update(`wa-receipt|${receipt}|${expires}`).digest('hex');
 if(!/^\d{10}$/.test(expires)||Number(expires)<Date.now()/1000||! /^[a-f0-9]{64}$/.test(sig)||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(expected)))return res.sendStatus(403);
 const {receipt:r}=await getReceiptDetails(receipt);const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const rows=[['Receipt number',r.receiptNumber],['Date',r.paymentDate],['Branch',r.branchName],['Student',r.studentName],['Student ID',r.memberId],['Seat',r.seatNumber],['Payment type',r.paymentType],['Period',`${r.periodFrom||''} – ${r.periodTo||''}`],['Fee','₹'+wpMoney(r.membershipFee)],['Deposit','₹'+wpMoney(r.depositAmount)],['Other','₹'+wpMoney(r.otherAmount)],['Total received','₹'+wpMoney(r.totalAmount)],['Mode',r.paymentMode],['Reference',r.referenceNumber]];
 res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Payment receipt</title><style>body{font:16px Arial;color:#172033;max-width:620px;margin:24px auto;padding:18px}h1{color:#1f4e78;font-size:24px}table{width:100%;border-collapse:collapse}td{padding:10px;border-bottom:1px solid #ddd;overflow-wrap:anywhere}td:first-child{font-weight:bold}button{margin-top:20px;padding:12px}@media print{button{display:none}}</style></head><body><h1>Wayforward Study Centre</h1><h2>Payment receipt</h2><p>${esc(r.branchAddress)}</p><table>${rows.map(([k,v])=>`<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table><p>System generated receipt for verified payment.</p><button onclick="window.print()">Print / Save as PDF</button></body></html>`);
}));

app.get('/api/files/:fileId', asyncRoute(async (req, res) => {
  const fileId = path.basename(cleanText(req.params.fileId, 200));
  const signature = cleanText(req.query.sig, 128);
  const expected = signFileId(fileId);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(403).json({ success: false, message: 'File link is invalid.' });
  const filePath = path.join(UPLOAD_DIR, fileId);
  try {
    await fs.access(filePath);
    res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');res.set('X-Content-Type-Options','nosniff');
    return res.sendFile(filePath);
  } catch (_) {
    return res.status(404).json({ success: false, message: 'File was not found.' });
  }
}));

// RPC endpoint used by the converted GitHub frontend.
let publicRpcWindow=0,publicRpcCount=0;
function allowPublicRpc(){const t=Date.now();if(t-publicRpcWindow>=60000){publicRpcWindow=t;publicRpcCount=0;}return ++publicRpcCount<=120;}
app.post('/api/rpc', asyncRoute(async (req, res) => {
  res.set('Cache-Control','no-store');
  const method = cleanText(req.body && req.body.method, 100);
  const args = Array.isArray(req.body && req.body.args) ? req.body.args : [];
  // Every new or unlisted method is private by default. Old payment keys do not bypass this gate.
  req.staffAuthenticated=staffAuth.verify(req);
  if(!req.staffAuthenticated&&!isPublicRpc(method))return res.status(401).json({success:false,message:'Admin login required'});
  if(!req.staffAuthenticated&&!allowPublicRpc())return res.status(429).json({success:false,message:'Too many public requests. Please retry shortly.'});

  if(!Object.prototype.hasOwnProperty.call(rpcHandlers,method))return res.status(501).json({success:false,message:'Unknown operation'});
  const handler = rpcHandlers[method];
  if (!handler) {
    return res.status(501).json({ success: false, code: 'METHOD_NOT_MIGRATED',
      message: `The ${method || 'requested'} operation is not yet migrated to the Node.js backend.` });
  }
  const result=await handler(args, req);
  return res.json(req.staffAuthenticated?refreshStoredUploadLinks(result):result);
}));

app.use((error, _req, res, _next) => {
  const message = error && error.message ? error.message : 'Unexpected server error.';
  const status = error && error.statusCode ? error.statusCode : 400;
  if (status >= 500) console.error(error);
  return res.status(status).json({ success: false, message });
});

app.listen(PORT, () => {
  console.log(`Studyhall Node API v1.17.0-rc.3 listening on port ${PORT}`);
  waLog('INSTANCE_STARTED',{instance:WA_INSTANCE,startedAt:WA_STARTED,diagnosticsEnabled:true});
  waStartupChecks().catch(error=>waLog('STARTUP_CHECK_FAILED',{error:waError(error)}));
  if(backgroundJobs){
  ensureWhatsAppTables().then(()=>admissionTick()).catch(e=>console.error('Admission initialization:',e.message));
  const timer=setInterval(()=>admissionTick().catch(e=>waLog('ADMISSION_SCHEDULER_FAILED',{error:waError(e)})),60000);timer.unref();
  subEnsure().then(subTick).catch(e=>console.error(e.message));const subTimer=setInterval(subTick,60000);subTimer.unref();
  wpTick();const payTimer=setInterval(wpTick,60000);payTimer.unref();
  }else{console.log('Studyhall background jobs paused for migration testing');}

});

process.on('SIGTERM', async () => {
  await pool.end().catch(() => {});
  process.exit(0);
});

