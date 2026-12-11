'use strict';
const crypto = require('node:crypto');
const PUBLIC_RPC = new Set([
  'getRegistrationFormData','submitStudentRegistration','getWaRegistrationContext',
  'getDailyWalkInFormData','submitDailyWalkIn','dwPublic',
  'getPaymentUploadFormData','submitPublicPaymentReceipt',
  'getWaDocumentContext','uploadWaDocument'
]);
function isPublicRpc(method) { return PUBLIC_RPC.has(method); }
function hashToken(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function createStaffAuth({username,password,now=Date.now,ttlMs=8*3600000,idleMs=30*60000,attemptLimit=12,attemptWindow=5*60000}={}) {
  if (typeof username !== 'string' || !/^[A-Za-z0-9_.@-]{3,80}$/.test(username)) throw new Error('Set STUDYHALL_ADMIN_USERNAME (3–80 letters, numbers or ._@-)');
  if (typeof password !== 'string' || password.length < 16 || password.length > 128 || /^(replace|change|your_|example)/i.test(password)) throw new Error('Set a private STUDYHALL_ADMIN_PASSWORD (16–128 characters)');
  const salt=crypto.randomBytes(32), expected=crypto.scryptSync(password,salt,64), userHash=hashToken(username);
  const sessions=new Map(); let failures=[];
  function sweep() {const t=now();for(const [k,v] of sessions)if(v.expiresAt<=t||v.lastSeen+idleMs<=t)sessions.delete(k); failures=failures.filter(t0=>t-t0<attemptWindow);}
  function login(user,pass){
    sweep(); if(failures.length>=attemptLimit)return {status:429,message:'Too many login attempts. Try again in a few minutes.'};
    if(typeof user!=='string'||typeof pass!=='string'||user.length>80||pass.length>128){failures.push(now());return {status:401,message:'Invalid username or password'};}
    const goodUser=crypto.timingSafeEqual(Buffer.from(hashToken(user),'hex'),Buffer.from(userHash,'hex'));
    const goodPass=crypto.timingSafeEqual(crypto.scryptSync(pass,salt,64),expected);
    if(!goodUser||!goodPass){failures.push(now());return {status:401,message:'Invalid username or password'};}
    // Bound session memory; revoke the oldest session before allowing a new one.
    if(sessions.size>=100)sessions.delete(sessions.keys().next().value);
    const token=crypto.randomBytes(32).toString('hex'),expiresAt=now()+ttlMs;
    sessions.set(hashToken(token),{expiresAt,lastSeen:now()});
    return {status:200,token,expiresAt,username};
  }
  function key(req){const match=/^Bearer ([a-f0-9]{64})$/.exec(String(req.get('authorization')||''));return match?hashToken(match[1]):null;}
  function verify(req){sweep();const k=key(req),record=k&&sessions.get(k);if(!record)return false;record.lastSeen=now();return true;}
  function logout(req){const k=key(req);if(k)sessions.delete(k);}
  return {login,verify,logout};
}
module.exports={createStaffAuth,isPublicRpc};
