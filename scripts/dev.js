// 同时启动后端（自动重启）和前端开发服务器
import { spawn } from 'node:child_process';

const run = (args) => spawn(process.execPath, args, { stdio: 'inherit' });
const procs = [run(['--disable-warning=ExperimentalWarning', '--watch', 'server/index.js']), run(['node_modules/vite/bin/vite.js'])];
const stop = () => procs.forEach((p) => p.kill());
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
procs.forEach((p) => p.on('exit', (code) => code && stop()));
