// 上下文工程包入口（开发文档第 18 章）。
// rust/ 是本地 rust-anything 实验产物，不进安装包（electron-builder 的 files 不含它）。
// 入口不能静态依赖它，否则打包后本地服务启动即 ERR_MODULE_NOT_FOUND 退出。
// 要在应用里跑 Rust 对照，得先把产物纳入构建，再改回从这里导出。
export * from "./types.ts";
export * from "./layout.ts";
export * from "./compact.ts";
export * from "./budget.ts";
export * from "./governor.ts";
