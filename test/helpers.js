// 测试辅助：启动 Rust 后端（无界面模式）
import path from 'node:path';
import fs from 'node:fs';

const exe = process.platform === 'win32' ? 'nuonuo.exe' : 'nuonuo';
export const BIN = ['debug', 'release'].map((p) => path.resolve('src-tauri/target', p, exe)).find((p) => fs.existsSync(p));
if (!BIN) throw new Error('找不到 Rust 可执行文件，请先运行：cd src-tauri && cargo build');
export const OWNER = 'test-owner-token-0123456789abcdef';

/** 向系统申请一个空闲端口，避免与其他程序冲突 */
export async function freePort() {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
