// 发布版本不显示控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--mcp") {
        // 作为 MCP 服务器（stdio）运行，供 Codex、Claude 等 AI 工具调用
        std::process::exit(nuonuo_lib::mcp::run());
    }
    if args.iter().any(|a| a == "--server") {
        // 无界面模式：只运行 HTTP 服务（用于测试或自动化）
        nuonuo_lib::run_headless();
        return;
    }
    nuonuo_lib::run();
}
