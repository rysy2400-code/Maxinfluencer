# Maxinfluencer 自动部署

推送 main 后，Web 与 Worker 按各自的路径过滤器独立发布。也可以在 Actions 对 main 手动运行。两个任务使用仓库 Secret `DEPLOY_SSH_KEY`。客户端核对部署公钥指纹及 `ops/known_hosts` 中的主机公钥。

| 角色 | 地址 | 服务 |
|---|---|---|
| Web | 23.91.97.129 | 发布 maxin-web，检查 binfluencer-web |
| Worker | 101.36.117.206 | 重启 health、shared、mail，另 7 个定时任务在下次触发时使用新目录 |

服务器上的 ubuntu 公钥条目使用 `restrict,command="/usr/local/libexec/maxin-release web"` 或对应的 worker 命令。脚本由管理员安装，属主为 root。修改仓库内的 `ops/maxin-release` 后需要通过管理通道单独更新两台机器上的脚本。部署权限允许发布会在生产环境执行的代码，需保护 main 分支和密钥。

两台机器均经已有 SSH 跳板 maxin-crawler-3 连接到内网地址，使用公网地址作为 HostKeyAlias 核对目标身份。跳板仅转发 TCP，不接收发布包或私钥。

每台机器的 `~/maxin-ci-角色/base` 保存上次成功发布的 Git 提交。首次接入基线为 8448c13f，保留了各服务既有的线上差异。下次发布会包含基线以来的运行时代码变更，包括此前跳过 CI 的提交。仅配置变化时只检查服务并推进基线。补丁冲突时先比对线上文件及对应提交，再通过管理通道处理。不要直接推进基线。

发布前在独立目录检查构建或 Worker 入口。切换使用 systemd 的 zz-maxin-ci.conf，失败时恢复原配置。历史发布目录保留在对应的 maxin-ci 目录，清理前需检查运行中任务、上一个版本和 node_modules、storage、data 的链接目标。定期检查磁盘余量。
