// 发版：node scripts/release.mjs 1.2.3
// 同步修改 package.json、src-tauri/Cargo.toml、src-tauri/tauri.conf.json 的版本号，提交并打标签 v1.2.3。
// 之后运行 git push --follow-tags，GitHub Actions 会自动测试、构建并发布。
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const version = process.argv[2]?.replace(/^v/, '');
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) {
  console.error('用法：npm run release <版本号>，例如 npm run release 0.3.0');
  process.exit(1);
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (git('status', '--porcelain')) {
  console.error('工作区有未提交的修改，请先提交或暂存。');
  process.exit(1);
}
if (git('tag', '--list', `v${version}`)) {
  console.error(`标签 v${version} 已存在。`);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
pkg.version = version;
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');

const conf = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8'));
conf.version = version;
fs.writeFileSync('src-tauri/tauri.conf.json', JSON.stringify(conf, null, 2) + '\n');

const cargo = fs.readFileSync('src-tauri/Cargo.toml', 'utf8');
fs.writeFileSync('src-tauri/Cargo.toml', cargo.replace(/^version = ".*"$/m, `version = "${version}"`));

// 更新 Cargo.lock 中本项目的版本
execFileSync('cargo', ['update', '--manifest-path', 'src-tauri/Cargo.toml', '-p', 'nuonuo', '--offline'], { stdio: 'inherit' });

git('add', 'package.json', 'package-lock.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock');
git('commit', '-m', `Release v${version}`);
git('tag', '-a', `v${version}`, '-m', `v${version}`);
console.log(`已创建提交与标签 v${version}。运行 git push --follow-tags 开始自动发布。`);
