本地内置的无构建前端依赖（均从 unpkg 下载官方 ESM 产物，供离线直接编译）：

- preact.module.js — preact@10.25.4 (MIT License)
  https://unpkg.com/preact@10.25.4/dist/preact.module.js
- hooks.module.js — preact@10.25.4/hooks (MIT License)
  https://unpkg.com/preact@10.25.4/hooks/dist/hooks.module.js
  唯一改动：将 `from"preact"` 改为相对路径 `from"./preact.module.js"`，并移除末尾 sourceMappingURL 注释。
- htm.module.js — htm@3.1.1 (Apache-2.0 License)
  https://unpkg.com/htm@3.1.1/dist/htm.module.js

如需升级，重新下载以上三个文件并保留 hooks.module.js 的相对导入路径即可，无需 npm。
