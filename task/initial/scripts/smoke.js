/* 真实启动冒烟：以 LEDGER_SMOKE=1 拉起 Electron，收集开窗标记、console 错误与页面截图。 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const outDir = process.env.SMOKE_OUT || path.join(root, 'smoke-out');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const t0 = Date.now();
// 不直接 spawn .cmd（Node 22 安全限制），改走 electron 包自带的 cli.js
const electronCli = path.join(root, 'node_modules', 'electron', 'cli.js');
if (!fs.existsSync(electronCli)) {
  console.error('electron cli not found — run npm install first');
  process.exit(2);
}
const child = spawn(process.execPath, [electronCli, '.'], {
  cwd: root,
  env: Object.assign({}, process.env, {
    LEDGER_SMOKE: '1',
    LEDGER_SMOKE_OUT: outDir,
    LEDGER_SMOKE_WAIT_MS: '45000'
  }),
  stdio: ['ignore', 'pipe', 'pipe']
});
let stderr = '';
child.stdout.on('data', d => process.stdout.write(d));
child.stderr.on('data', d => { stderr += d; });

const timer = setTimeout(() => {
  console.error('smoke: TIMEOUT');
  child.kill('SIGKILL');
  process.exit(1);
}, 90000);

child.on('exit', (code) => {
  clearTimeout(timer);
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const marker = path.join(outDir, 'smoke-marker.txt');
  const shot = path.join(outDir, 'smoke-page.png');
  const consoleLog = path.join(outDir, 'smoke-console.log');
  let ok = code === 0 && fs.existsSync(marker) && fs.existsSync(shot) && fs.statSync(shot).size > 1000;
  const consoleErrors = fs.existsSync(consoleLog)
    ? fs.readFileSync(consoleLog, 'utf8').split('\n').filter(l => l.startsWith('error '))
    : [];
  if (consoleErrors.length > 0) ok = false;
  console.log(`smoke: exit=${code} secs=${secs} marker=${fs.existsSync(marker)} shot=${fs.existsSync(shot)} consoleErrors=${consoleErrors.length}`);
  if (consoleErrors.length) console.log(consoleErrors.slice(0, 10).join('\n'));
  if (stderr.trim()) console.error('stderr tail:', stderr.slice(-500));
  process.exit(ok ? 0 : 1);
});
