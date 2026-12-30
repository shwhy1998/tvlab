# 飞牛打包与发布

- `manifest`：飞牛应用清单（`appname=tvlab`，`checkport=false` 以支持安装/配置自定义端口）。
- `wizard/install` 与 `wizard/config`：飞牛安装向导和应用中心「配置」向导，用于设置局域网服务端口（默认 `8787`）。
- `install_callback` 与 `config_callback`：校验并持久化端口到 `$TRIM_PKGETC/port.env`；修改配置后若服务正在运行会自动重启生效。
- `main`：负责 NAS 上的启停、端口读取、数据目录绑定和健康检查。
- `build.mjs`：校验并打包 x86-64 与 ARM64 的 Linux 静态二进制、向导与回调脚本，并自动规整 tar 内 POSIX 权限（`0755`）、LF 换行与 `manifest` MD5 校验。默认读取 `target/fnos/`，可用 `TVLAB_BINARIES`、`TVLAB_DIST` 和 `FNPACK` 覆盖路径。
- `smoke-test.sh`：在 Linux 上用当前架构的二进制验证启停、只读订阅、`/tv/*` 融合接口、台标、ETag 和飞牛管理员网关。可选参数为测试端口，默认 `18787`。
- `check-package.sh`：核对 FPK 中的可执行文件并在 `dist/` 生成 SHA-256 校验文件。
- `publish.sh`：旧版独立 FPK 发布辅助脚本（现由根目录 `.github/release.mjs` 与统一工作流托管发版）。

[发布工作流](../.github/workflows/release.yml) 采用双轨独立发版与各轨留新机制：飞牛管理台读取根目录 `VERSION` 产出 `vX.Y.Z`（`Latest`，仅 `TVLab-<VERSION>-fnOS.fpk` + `.sha256`），Android TV 客户端读取 `tvplayer/VERSION` 产出 `tv-vX.Y.Z`（仅 `TVLab-<VERSION>-TV.apk` + `.sha256`）。在 `dev` 按变更轨道分别构建并发布预发布包，合入 `main` 后零重编转正并自动清理同轨旧 Release 与 tag，各轨仅保留最新 1 个正式版。只修改 `README.md` 或 `fnos/README.md` 不会触发该工作流。
