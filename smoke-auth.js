'use strict';
// Run ONLY from the Coolify application container. Reads runtime environment;
// never logs credentials, tokens, student records, or branch details.
const base='http://127.0.0.1:'+Number(process.env.PORT||3000);
const origin='https://prasath09.github.io';
const user=process.env.STUDYHALL_ADMIN_USERNAME,pass=process.env.STUDYHALL_ADMIN_PASSWORD;
const assert=require('node:assert/strict');
async function run(){
 if(!user||!pass)throw new Error('Admin environment credentials are missing');
 async function get(path,opts={}){return fetch(base+path,{...opts,signal:AbortSignal.timeout(15000)});}
 async function rpc(method,token){return get('/api/rpc',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify({method,args:[]})});}
 let token;
 try{
  let r=await get('/api/health');assert.equal(r.status,200);let j=await r.json();assert.equal(j.version,'1.16.2');assert.equal(j.database,'connected');assert.equal(j.staffAuthRequired,true);assert.equal(j.keylessTestMode,false);console.log('PASS: v1.16.2 health and database');
  r=await get('/api/rpc',{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type,authorization'}});assert.equal(r.status,204);assert.equal(r.headers.get('access-control-allow-origin'),origin);assert.match(r.headers.get('access-control-allow-headers')||'',/authorization/i);console.log('PASS: internal CORS preflight');
  r=await rpc('getDashboardInitialData');assert.equal(r.status,401);console.log('PASS: anonymous dashboard blocked');
  r=await rpc('getRegistrationFormData');assert.equal(r.status,200);j=await r.json();assert.equal(j.success,true);console.log('PASS: public registration branch data');
  r=await get('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify({username:user,password:pass})});assert.equal(r.status,200);j=await r.json();assert.ok(j.success&&/^[a-f0-9]{64}$/.test(j.token));token=j.token;console.log('PASS: staff login');
  r=await rpc('getDashboardInitialData',token);assert.equal(r.status,200);j=await r.json();assert.equal(j.success,true);assert.ok(Array.isArray(j.branches));console.log('PASS: authenticated dashboard branch count:',j.branches.length);
  r=await get('/api/auth/logout',{method:'POST',headers:{Authorization:'Bearer '+token}});assert.equal(r.status,200);r=await rpc('getDashboardInitialData',token);assert.equal(r.status,401);console.log('PASS: logout revokes session');token=null;
  console.log('ALL INTERNAL AUTH SMOKE CHECKS PASSED');
 }finally{if(token)await get('/api/auth/logout',{method:'POST',headers:{Authorization:'Bearer '+token}}).catch(()=>{});}
}
run().catch(e=>{console.error('SMOKE CHECK FAILED:',e.message);process.exitCode=1;});
