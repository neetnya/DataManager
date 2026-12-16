# DataManager

本地 SQLite 桌面表格数据管理工具。

## 功能

- **多表与列配置**：创建、重命名、排序和删除数据表；配置列的唯一、分组、排序、URL、快捷查询与被查询属性。
- **表格操作**：单元格原地编辑、分组列候选下拉、编辑整行、连续添加、拖拽与键盘局部矩形选区、TSV 复制粘贴、10 步撤销。
- **筛选与查询**：逐列模糊筛选、分组下拉筛选、空值筛选、标签筛选、基于剪贴板的快捷查询。
- **标签管理**：支持行标签和分组标签，支持单行或多选行批量增删、重命名与删除。
- **导入导出与备份**：CSV 导入导出、启动自动本地备份与历史清理、本地及 WebDAV 备份与恢复。
- **外观设置**：浅色 / 深色主题、自定义字体、字号、粗体/斜体、行高与网格线。

## 快捷键

| 快捷键 | 说明 |
| --- | --- |
| `Ctrl+F` | 快捷查询（读取剪贴板内容） |
| `Ctrl+N` | 添加新行 |
| `Ctrl+E` / `F2` | 编辑整行 |
| `Enter` / 双击 | 编辑单元格（URL 列双击打开链接） |
| `Ctrl+C` / `Ctrl+V` | 复制 / 粘贴选区 |
| `Ctrl+Z` | 撤销 |
| `Ctrl+A` | 全选 |
| `Ctrl+Shift+C` | 清除所有筛选 |
| `Delete` | 删除选中行 |

## 目录结构

- `crates/datamanager-core/`：核心逻辑（数据库、查询、标签、CSV、本地备份与 WebDAV）
- `src-tauri/`：桌面端入口与系统接口
- `frontend/`：Vite + Preact + TypeScript 前端界面代码

## 环境要求（Windows）

- Rust（stable，MSVC 工具链）
- Node.js（>= 18）与 npm
- Microsoft Edge WebView2 Runtime

## 构建与运行

```powershell
# 首次拉取后安装前端依赖
npm --prefix frontend install

# 开发模式（推荐，自动启动 Vite 热重载 + Tauri 窗口）
cargo tauri dev

# 或手动构建前端后直接通过 cargo 运行 / 打包
npm --prefix frontend run build
cargo run

# 编译便携版可执行文件（输出至 target/release/datamanager-app.exe）
cargo build --release

# 运行核心库测试
cargo test -p datamanager-core
```

如需生成安装包，可安装 `tauri-cli` 后执行 `cargo tauri build`（会自动执行 `npm --prefix frontend run build`）。

## 数据文件

默认读取可执行文件同级目录，也可通过环境变量 `DATAMANAGER_HOME` 指定目录：

- `Data/data.sqlite`：数据库文件
- `Backup/`：本地备份目录
- `config.json`：应用配置
