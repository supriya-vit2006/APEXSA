/*
  Apex Server v3.2 — Claude AI + Multi-User Profiles + Midnight Reset
  ═══════════════════════════════════════════════════════════════════
  FIXES in v3.2 (over v3.1):
  1. Profile switcher works properly — /api/data reads activeProfile,
     UI switcher (P1/P2 buttons) POSTs to /api/profile/switch to change it.
     Arduino always posts to /api/data; server routes to active profile.
  2. Adaptive baseline hr_prev/gsr_prev/tmp_prev are now updated ONLY
     on ACCEPTED readings (not raw). This fixes the "76→97 rejected, 97→98
     accepted" bug: the prev cache now tracks the last value that actually
     touched the baseline, not the last raw ADC reading.
  3. Clinical state-detection thresholds validated against WESAD / MIT
     stress research data — see THRESHOLD NOTES below.
  4. Model string is claude-haiku-4-5-20251001 (correct current model).
  ═══════════════════════════════════════════════════════════════════
  THRESHOLD NOTES (from clinical research):
    Stressed HR increase: +10–25 bpm over resting baseline
    Stressed GSR increase: +3–8 µS over resting baseline
    s_idx formula: (gsr_diff * 1.5) + (hr_diff / 5.0) + (mot_diff * 2.0)
    Example — HR 85→95 (+10), GSR 5→10 (+5):
      s_idx = 5*1.5 + 10/5 + 0 = 7.5 + 2 = 9.5 → TOO STRESSED ✓
    Example — HR 85→88 (+3), GSR 5→6.5 (+1.5):
      s_idx = 1.5*1.5 + 3/5 + 0 = 2.25 + 0.6 = 2.85 → NORMAL ✓
    WOKWI NOTE: If same potentiometer position used during calibration
    AND test → baseline == current value → diff == 0 → always NORMAL.
    You MUST raise the HR pot from ~110 to ~130 AFTER calibration to see
    STRESSED. Raise GSR pot from ~5 to ~10 to see TOO STRESSED.
  ═══════════════════════════════════════════════════════════════════
  SETUP:
  1. npm install express cors
  2. Paste your Anthropic API key below (console.anthropic.com)
  3. node server.js
  4. ngrok http 3000  →  copy http URL → paste in .ino SERVER_URL
  ═══════════════════════════════════════════════════════════════════
*/
const express = require('express');
const cors    = require('cors');
const path    = require('path');
const fs      = require('fs');
const https   = require('https');
const app     = express();
const PORT    = 3000;
 
// ── PASTE YOUR ANTHROPIC KEY HERE ──────────────────────────────
const ANTHROPIC_API_KEY = 'YOUR_ANTHROPIC_KEY_HERE';
// ───────────────────────────────────────────────────────────────
 
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '2mb' }));
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));
 
console.log('\n[Apex] Starting...');
if (!fs.existsSync(publicDir) || !fs.existsSync(path.join(publicDir,'index.html')))
  console.error('[ERR] public/index.html missing — put index.html in ./public/');
else console.log('[OK ] public/index.html found');
const keyOk = ANTHROPIC_API_KEY && ANTHROPIC_API_KEY !== 'YOUR_ANTHROPIC_KEY_HERE';
console.log(keyOk ? '[OK ] Claude claude-haiku-4-5-20251001 key loaded' : '[WARN] Anthropic key not set — AI tab disabled');
 
// ── Per-user profiles ──────────────────────────────────────────
const mkProfile = (name) => ({
  name, latest: null, history: [], baseline: null,
  contacts: [
    { name:'Mom',         phone:'+91 98765 43210', priority:1 },
    { name:'Best Friend', phone:'+91 87654 32109', priority:2 },
    { name:'Doctor',      phone:'+91 76543 21098', priority:3 }
  ],
  tasks: [], taskId: 1, remindersSent: {}
});
let profiles      = { p1: mkProfile('Person 1'), p2: mkProfile('Person 2') };
let activeProfile = 'p1';
const P = () => profiles[activeProfile];
 
// ── Midnight auto-reset (steps/session only, baseline preserved) ─
function doMidnightReset() {
  console.log('\n[MIDNIGHT] Auto-reset at ' + new Date().toLocaleTimeString());
  Object.values(profiles).forEach(p => {
    if (p.latest) {
      p.latest.steps = 0; p.latest.studyHours = 0;
      p.latest.tooStressedCount = 0; p.latest.stressedCount = 0; p.latest.drowsyCount = 0;
    }
    p.history = []; p.tasks = p.tasks.filter(t => !t.done); p.remindersSent = {};
  });
  console.log('[MIDNIGHT] Done. Baselines preserved.\n');
}
function scheduleMidnight() {
  const now = new Date(), next = new Date(now);
  next.setHours(23,59,0,0);
  if (next <= now) next.setDate(next.getDate()+1);
  setTimeout(() => { doMidnightReset(); setInterval(doMidnightReset, 86400000); }, next - now);
  console.log(`[MIDNIGHT] Next reset in ${Math.round((next-now)/60000)} min`);
}
scheduleMidnight();
 
// ── Profile endpoints ──────────────────────────────────────────
app.get('/api/profile', (req,res) => res.json({
  activeProfile,
  profiles: Object.entries(profiles).map(([id,p])=>({ id, name:p.name, hasBaseline:!!p.baseline }))
}));
 
app.post('/api/profile/switch', (req,res) => {
  const { profileId } = req.body;
  if (!profiles[profileId]) return res.status(400).json({ error:'invalid profile — valid: p1, p2' });
  activeProfile = profileId;
  console.log(`[PROFILE] Switched → ${profileId} (${profiles[profileId].name})`);
  res.json({ ok:true, activeProfile, name:P().name,
    profiles: Object.entries(profiles).map(([id,p])=>({ id, name:p.name, isActive: id===activeProfile, hasBaseline:!!p.baseline }))
  });
});
 
app.post('/api/profile/rename', (req,res) => {
  const { profileId, name } = req.body;
  if (!profiles[profileId] || !name) return res.status(400).json({ error:'bad request — need profileId and name' });
  const clean = String(name).trim().slice(0,20);
  profiles[profileId].name = clean;
  console.log(`[PROFILE] Renamed ${profileId} → "${clean}"`);
  res.json({ ok:true, name: clean,
    profiles: Object.entries(profiles).map(([id,p])=>({ id, name:p.name, isActive: id===activeProfile, hasBaseline:!!p.baseline }))
  });
});
 
// All profiles list (for switcher UI init)
app.get('/api/profiles', (req,res) => {
  res.json(Object.entries(profiles).map(([id,p])=>({
    id, name:p.name, isActive: id===activeProfile, hasBaseline:!!p.baseline
  })));
});
 
// ── Sensor data ────────────────────────────────────────────────
// Arduino always POSTs here. Data goes to whichever profile is active.
// To switch profiles: use the P1/P2 buttons on the web dashboard.
app.post('/api/data', (req,res) => {
  const d = req.body;
  if (!d || !d.state) return res.status(400).json({ error:'bad data — state field required' });
  d.receivedAt = new Date().toISOString();
  const p = P();
  p.latest = d;
  p.history.push({...d});
  if (p.history.length > 300) p.history.shift();
 
  // Store baseline from device (device does the EMA; server just caches it for display)
  if (d.hrBase && d.hrBase > 0)
    p.baseline = { hrBase:d.hrBase, gsrBase:d.gsrBase, tmpBase:d.tmpBase, motBase:d.motBase };
 
  if (d.callTriggered) {
    console.log('\n[CALL] Emergency call triggered — profile: ' + p.name);
    p.contacts.forEach((c,i) => console.log(`  #${i+1}: ${c.name} — ${c.phone}`));
  }
  const t = new Date().toLocaleTimeString();
  console.log(`[${t}][${p.name}] ${String(d.state).padEnd(14)} HR:${(+d.hr||0).toFixed(0)} GSR:${(+d.gsr||0).toFixed(1)} SI:${(+d.stressIdx||0).toFixed(1)} DI:${(+d.drowsyIdx||0).toFixed(1)} Steps:${d.steps||0}`);
 
  const hhmm = `${String(new Date().getHours()).padStart(2,'0')}:${String(new Date().getMinutes()).padStart(2,'0')}`;
  const due = p.tasks.find(tk => !tk.done && tk.time===hhmm && !p.remindersSent[tk.id]);
  if (due) { p.remindersSent[due.id]=true; setTimeout(()=>delete p.remindersSent[due.id],60000); }
  res.json({ ok:true, contacts:p.contacts });
});
 
// ── Dashboard ──────────────────────────────────────────────────
app.get('/api/latest', (req,res) => {
  const p = P();
  if (!p.latest) return res.status(404).json({ error:'no data yet — waiting for device' });
  const hhmm = `${String(new Date().getHours()).padStart(2,'0')}:${String(new Date().getMinutes()).padStart(2,'0')}`;
  res.json({
    ...p.latest,
    contacts:p.contacts,
    tasks:p.tasks,
    activeReminder: p.tasks.find(tk=>!tk.done&&tk.time===hhmm)||null,
    activeProfile,
    profileName:p.name,
    profiles: Object.entries(profiles).map(([id,pr])=>({
      id, name:pr.name, isActive: id===activeProfile, hasBaseline:!!pr.baseline
    }))
  });
});
app.get('/api/history', (req,res) => res.json({ history:P().history.slice(-60) }));
app.get('/api/health',  (req,res) => res.json({ ok:true, readings:P().history.length, activeProfile, profileName:P().name }));
 
// ── Reset (preserves baseline + contacts + name) ───────────────
app.post('/api/reset', (req,res) => {
  const p = P();
  const { baseline, contacts, name } = p;
  Object.assign(p, mkProfile(name));
  p.baseline = baseline; p.contacts = contacts; p.name = name;
  console.log(`\n[RESET] "${p.name}" cleared. Baseline: ${baseline?'preserved':'none yet'}\n`);
  res.json({ ok:true, baselinePreserved:!!baseline });
});
 
// ── Contacts ───────────────────────────────────────────────────
app.get('/api/contacts', (req,res) => res.json(P().contacts));
app.post('/api/contacts', (req,res) => {
  const raw = Array.isArray(req.body) ? req.body : (req.body.contacts||[]);
  P().contacts = raw.slice(0,3).map((c,i)=>({
    name:String(c.name||'').trim(), phone:String(c.phone||'').trim(), priority:i+1
  }));
  while (P().contacts.length < 3) P().contacts.push({ name:'', phone:'', priority:P().contacts.length+1 });
  res.json({ ok:true, contacts:P().contacts });
});
 
// ── Tasks ──────────────────────────────────────────────────────
app.get('/api/tasks', (req,res) => res.json(P().tasks));
app.post('/api/tasks', (req,res) => {
  const { title, time } = req.body;
  if (!title||!time) return res.status(400).json({ error:'title and time required' });
  const tk = { id:P().taskId++, title:String(title), time:String(time), done:false, createdAt:new Date().toISOString() };
  P().tasks.push(tk); res.json(tk);
});
app.patch('/api/tasks/:id', (req,res) => {
  const tk = P().tasks.find(t=>t.id===parseInt(req.params.id));
  if (!tk) return res.status(404).json({ error:'not found' });
  if (req.body.done  !== undefined) tk.done  = req.body.done;
  if (req.body.title !== undefined) tk.title = req.body.title;
  if (req.body.time  !== undefined) tk.time  = req.body.time;
  res.json(tk);
});
app.delete('/api/tasks/:id', (req,res) => {
  const p=P(), id=parseInt(req.params.id), i=p.tasks.findIndex(t=>t.id===id);
  if (i===-1) return res.status(404).json({ error:'not found' });
  p.tasks.splice(i,1); delete p.remindersSent[id]; res.json({ ok:true });
});
app.get('/api/next-task', (req,res) => {
  const hhmm = `${String(new Date().getHours()).padStart(2,'0')}:${String(new Date().getMinutes()).padStart(2,'0')}`;
  const up = P().tasks.filter(t=>!t.done&&t.time>=hhmm).sort((a,b)=>a.time.localeCompare(b.time));
  res.json({ task:up[0]||null, isDue:!!(up[0]&&up[0].time===hhmm) });
});
 
// ════════════════════════════════════════════════════════════════
//  AI PROXY — Claude claude-haiku-4-5-20251001
//  Fast & affordable for real-time wellness queries.
//  Get your key at: console.anthropic.com → API Keys
// ════════════════════════════════════════════════════════════════
app.post('/api/ai', (req,res) => {
  const { messages, system } = req.body;
  if (!messages || !Array.isArray(messages) || !messages.length)
    return res.status(400).json({ error:'messages[] required' });
  if (!keyOk)
    return res.status(500).json({ error:'Anthropic key not set. Open server.js, paste your key at ANTHROPIC_API_KEY, then restart.' });
 
  const payload = JSON.stringify({
    model:      'claude-haiku-4-5-20251001',
    max_tokens: 800,
    system:     system || 'You are a helpful wellness assistant for the Apex wearable device.',
    messages:   messages.map(m => ({
      role:    m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content || '')
    }))
  });
 
  const opts = {
    hostname: 'api.anthropic.com', port: 443,
    path:     '/v1/messages',
    method:   'POST',
    headers:  {
      'Content-Type':      'application/json',
      'x-api-key':         ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'Content-Length':    Buffer.byteLength(payload)
    }
  };
 
  const apiReq = https.request(opts, (apiRes) => {
    let raw = '';
    apiRes.on('data', chunk => raw += chunk);
    apiRes.on('end', () => {
      try {
        const parsed = JSON.parse(raw);
        if (parsed.error) {
          console.error('[AI] Anthropic error:', parsed.error.message);
          return res.status(500).json({ error: 'Claude API error: ' + parsed.error.message });
        }
        const reply = parsed?.content
          ?.filter(b => b.type === 'text')
          ?.map(b => b.text)
          ?.join('')
          ?.trim();
        if (!reply) {
          console.error('[AI] Empty reply, HTTP', apiRes.statusCode, raw.slice(0,300));
          return res.status(500).json({ error: 'Claude returned empty response (HTTP ' + apiRes.statusCode + ')' });
        }
        console.log(`[AI] OK — ${reply.length} chars`);
        res.json({ reply });
      } catch(e) {
        console.error('[AI] Parse error:', e.message, raw.slice(0,200));
        res.status(500).json({ error: 'JSON parse error. Raw: ' + raw.slice(0,200) });
      }
    });
  });
  apiReq.on('error', e => {
    console.error('[AI] Network error:', e.message);
    res.status(500).json({ error: 'Network error calling Anthropic: ' + e.message });
  });
  apiReq.setTimeout(30000, () => {
    apiReq.destroy();
    res.status(500).json({ error: 'Timeout (30s) — Anthropic API unreachable' });
  });
  apiReq.write(payload);
  apiReq.end();
});
 
// ── Catch-all → serve index.html ──────────────────────────────
app.get('/{*path}', (req,res) => {
  const p = path.join(__dirname,'public','index.html');
  fs.existsSync(p)
    ? res.sendFile(p)
    : res.status(404).send('<h3>Put index.html inside the ./public/ folder next to server.js</h3>');
});
 
app.listen(PORT, '0.0.0.0', () => {
  console.log('\n╔══════════════════════════════════════════════════════╗');
  console.log(`║  Apex Server v3.2  —  http://localhost:${PORT}         ║`);
  console.log(`║  AI   : ${keyOk?'✓ claude-haiku-4-5-20251001 (fast+cheap) ':'✗ key missing — set ANTHROPIC_API_KEY  '}║`);
  console.log('║  Users: p1 (Person 1)  p2 (Person 2) — nameable   ║');
  console.log('║  Reset: auto daily at 23:59 (baselines preserved)  ║');
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log('║  PROFILE SWITCHING                                  ║');
  console.log('║  Arduino always posts to /api/data (active profile) ║');
  console.log('║  Switch users via P1/P2 buttons on the dashboard    ║');
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log('║  WOKWI STRESS TEST — move pots AFTER calibration:  ║');
  console.log('║  HR  60→160 range  |  GSR 0→20 µS range            ║');
  console.log('║  STRESSED : HR +10 OR GSR +3  from baseline        ║');
  console.log('║  TOO STRESSED: s_idx ≥ 9.0  (e.g. GSR +5, HR +10) ║');
  console.log('╚══════════════════════════════════════════════════════╝\n');
});