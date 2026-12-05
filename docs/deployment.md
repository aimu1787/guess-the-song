# 部署指南（docker）

这份文档里的每条命令都是**实跑过的**（macOS + Docker Desktop，基础镜像 `node:22-alpine`）。
照着抄能跑通的最小部署、验证、重启、清空流程，以及踩过的坑，都写在这里。

两条路径任选其一：

| 路径 | 适合 | 数据落在 | 章节 |
|---|---|---|---|
| A. `docker compose` | 一台机器长期跑，要改页面不用重新 build | 宿主 `./data/guess-the-song.db` | [路径 A](#路径-adocker-compose) |
| B. `docker` | NAS / 只想跑一个容器 | 命名卷（如 `sa-cold-data`） | [路径 B](#路径-bdocker不用-compose) |

日常「更新代码 → 重启 → 验收」直接用仓库根目录的 [`deploy.sh`](#一键部署deploysh日常更新用这个)；
下面两条路径是冷启动与手工操作时用的。

---

## 冷启动前置（clone 下来第一次部署）

从仓库里取一份干净副本（不带 `.env`、不带 `data/`）：

```bash
mkdir -p /tmp/sa-deploy && cd /path/to/guess-the-song && git archive HEAD | tar -x -C /tmp/sa-deploy
cd /tmp/sa-deploy
```

没有 `.env`、没有 `data/` 也能直接起，行为是：

- **没有 `.env`**：曲库地址不来自服务器，`GET /dav/config` 返回 `{"configured":false,…}`；
  建房要么在请求体里带 `dav`（地址/账号/密码），要么先让服务器知道曲库，否则直接 400：
  `{"ok":false,"error":"还没连 WebDAV 曲库：建房时填地址，或让服务器配好环境变量 DAV_URL"}`。
  启动日志会打一行「曲库：没配环境变量，建房时在页面上填地址和账号」。
- **没有 `data/`**：容器启动时自己建；宿主上 `docker compose` 会自动出现 `./data/`（目录由 docker 创建）。
  数据库文件默认 `./data/guess-the-song.db`（相对容器工作目录 `/app`）。
- **端口**：容器内固定 `8765`；宿主端口在 `ports` 左边，见下面。

---

## 路径 A：docker compose

### 1. 改宿主端口（按需）

`docker-compose.yml` 里默认是 `"8765:8765"`。左边是**宿主端口**，右边是**容器端口**（不要动右边）。
只给本机用，建议写成 `"127.0.0.1:8765:8765"`；宿主的 8765 被别的服务占着（本机就有一个长期服务占 8765），
就把左边换成别的空闲端口，例如：

```yaml
    ports:
      - "127.0.0.1:18780:8765"
```

本次实跑就是改成 `"127.0.0.1:18780:8765"` 跑通的（下面所有 `curl` 都指 `127.0.0.1:18780`）。

### 2. 起

```bash
cd /tmp/sa-deploy
docker compose up -d --build
docker compose ps
docker inspect --format '{{.State.Health.Status}}' guess-the-song
```

`docker compose ps` 里 STATUS 显示 `(healthy)` 就绪。
本次实跑：`up -d --build` 用了 11.85s（镜像层有缓存），`starting` → `healthy` 约 30 秒
（compose 的 healthcheck `interval: 30s` / `start_period: 5s`，**第一次探测就要等几十秒，别急着判失败**）。

### 3. 验收

```bash
curl -sS http://127.0.0.1:18780/version
# {"version":"0.1.0"}

curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18780/
# 200

curl -sS http://127.0.0.1:18780/dav/config
# 没配曲库时：{"configured":false,"url":"","user":"","hasUser":false,"hasPass":false}
```

启动日志里该有的那一行（`docker logs guess-the-song`）：

```
# 歌er特熟 v0.1.0 已启动：http://127.0.0.1:8765/
```

### 4. 配曲库（WebDAV）

写在宿主同目录的 `.env` 里（唯一的写法；不要写进 `docker-compose.yml` 的 `environment`）：

```
DAV_URL=http://host.docker.internal:18931/我的共享/音乐/
DAV_USER=davuser
DAV_PASS=davpass
```

为什么不让 compose 用 `${DAV_URL:-}` 注入：`server/env.mjs` 按「这个键在不在 `process.env` 里」判优先级，
compose 注入的空串也算存在，会把 `/app/.env` 里的值挡掉（`server/env.mjs:23` 的 `key in process.env`）。
`.env` 在 `./:/app:ro` 这个只读挂载里，容器天然读得到，且它不在静态白名单里（页面取不到）。

改完 `.env` **不需要重建镜像、也不需要 `up -d`**，重启进程即可（`serve.mjs` 启动时才读 `.env`）：

```bash
docker compose restart guess-the-song
```

> 只有本次「把凭据从 compose 挪到 .env」这种**容器 env 本身变了**的改动，才要 `docker compose up -d` 重建一次容器。

```bash
curl -sS http://127.0.0.1:18780/dav/config
# {"configured":true,"url":"http://host.docker.internal:18931/我的共享/音乐/","user":"davuser","hasUser":true,"hasPass":true}
```

容器里访问宿主机要用 `host.docker.internal`（compose 里已经配了 `extra_hosts: host.docker.internal:host-gateway`）；
容器内的 `127.0.0.1` 指容器自己，WebDAV 在别的机器上就填那台机器的局域网 IP。

自签证书的 NAS：在同一个 `.env` 里加 `DAV_INSECURE=1`（`docker-compose.yml` 里那行注释已挪到 `.env` 的说明里）。
本次实跑用的是明文 http 的替身曲库，**自签证书这条没实测**。

### 5. 功能冷启动：建房间 → 重启 → 房间还在

```bash
RID=$(curl -sS -X POST -H 'content-type: application/json' \
  -d '{"name":"冷启动","mode":"solo","totalSongs":3}' \
  http://127.0.0.1:18780/api/room | python3 -c 'import sys,json;print(json.load(sys.stdin)["roomId"])')
# RID=f5867355

# 历史做法（已不需要）：只建房不落盘，要再来一次「有变更」的操作（join / ready / chat / loaded …）
# 现在建房即落盘（见下面「实跑踩到的坑」第 1 条），下面这次 join 只是多一个人在场。
curl -sS -o /dev/null -w 'join=%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{"name":"乙"}' "http://127.0.0.1:18780/api/room/$RID/join"
# join=200

docker compose restart
sleep 10
curl -sS "http://127.0.0.1:18780/api/room/$RID/state" | head -c 120
# {"ok":true,"state":{"id":"f5867355","phase":"lobby","mode":"solo",…}

docker logs --tail 3 guess-the-song
# 歌er特熟 v0.1.0 已启动：http://127.0.0.1:8765/
# 从 ./data/guess-the-song.db 接回了 1 个没打完的房间
```

数据落在宿主的 `./data/guess-the-song.db`（旁边还有 `-wal` / `-shm`，是 SQLite 的 WAL 模式，别手动删）。

---

## 路径 B：docker（不用 compose）

```bash
cd /tmp/sa-deploy

docker build --no-cache -t guess-the-song:cold .
# 本次实跑 1.27s（基础镜像本机已有）

docker run -d --name sa-cold \
  -p 127.0.0.1:18781:8765 \
  -v sa-cold-data:/app/data \
  --add-host host.docker.internal:host-gateway \
  -e DAV_URL='http://host.docker.internal:18931/我的共享/音乐/' \
  -e DAV_USER=davuser -e DAV_PASS=davpass \
  guess-the-song:cold
```

- `-v sa-cold-data:/app/data`：命名卷（**推荐**）。容器删了数据还在，`docker rm -f sa-cold` 再起同一个房间还在。
- 不用 compose 就没有 `.env` 兜底，曲库必须用 `-e` 传。

验收（同路径 A，只是端口是 18781）：

```bash
curl -sS http://127.0.0.1:18781/version            # {"version":"0.1.0"}
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18781/   # 200
curl -sS http://127.0.0.1:18781/dav/config         # configured=true
docker inspect --format '{{.State.Health.Status}}' sa-cold   # healthy
```

建房间 → 重启 → 房间还在（本次实跑 RID=500fc023）：

```bash
RID=$(curl -sS -X POST -H 'content-type: application/json' \
  -d '{"name":"冷启动B","mode":"solo","totalSongs":3}' \
  http://127.0.0.1:18781/api/room | python3 -c 'import sys,json;print(json.load(sys.stdin)["roomId"])')
curl -sS -o /dev/null -w 'join=%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{"name":"乙"}' "http://127.0.0.1:18781/api/room/$RID/join"

docker restart sa-cold && sleep 8
curl -sS "http://127.0.0.1:18781/api/room/$RID/state" | head -c 120
# {"ok":true,"state":{"id":"500fc023","phase":"lobby","mode":"solo",…}
# docker logs sa-cold → 从 ./data/guess-the-song.db 接回了 1 个没打完的房间
```

**容器删了数据还在**（命名卷）：

```bash
docker rm -f sa-cold
docker run -d --name sa-cold -p 127.0.0.1:18781:8765 -v sa-cold-data:/app/data \
  --add-host host.docker.internal:host-gateway \
  -e DAV_URL='http://host.docker.internal:18931/我的共享/音乐/' -e DAV_USER=davuser -e DAV_PASS=davpass \
  guess-the-song:cold
sleep 10
curl -sS "http://127.0.0.1:18781/api/room/500fc023/state" | head -c 120
# {"ok":true,"state":{"id":"500fc023",…}   ← 房间还在
```

---

## 数据落在哪 / `DB_PATH=:memory:`

- 默认 `./data/guess-the-song.db`（相对工作目录；容器里就是 `/app/data/guess-the-song.db`）。
- **路径 A**：宿主 `./data/`（compose 挂 `./:/app:ro` 只读 + `./data:/app/data` 可写，两条都要）。
- **路径 B**：命名卷 `sa-cold-data` 挂 `/app/data`。
- `DB_PATH=:memory:` = **只在内存里**，落盘全丢，进程一停就没了（测试/一次性演练用）。
  改法：`docker compose` 里给服务加 `DB_PATH: ":memory:"`，或 `docker run -e DB_PATH=':memory:'`。
  本次用它起过一次纯本地服务（`PORT=18782 DB_PATH=:memory: node serve.mjs`），启动与 400 提示都正常。
- 清空数据 = 删 db 文件 + 重启：
  - 路径 A：`docker compose down -v && rm -f data/guess-the-song.db* && docker compose up -d`
  - 路径 B：`docker rm -f sa-cold && docker volume rm sa-cold-data && docker run …`（同一条 `docker run`）

---

## 一键部署：`deploy.sh`（日常更新用这个）

`deploy.sh` 在仓库根目录，把「更新代码 →（可选）重建镜像 → 重启 → 验收」串成一条命令。
只用 bash + git + docker，NAS 上没装 Node 也能跑。

```bash
cd /path/to/guess-the-song

./deploy.sh                  # 交互：问要不要换分支、要不要重建镜像
./deploy.sh --branch main    # 指定分支，不问
./deploy.sh --build          # 顺带重建镜像
./deploy.sh --no-update      # 只重启（刚改完 .env 时用）
./deploy.sh --yes            # 无人值守：当前分支、不重建
bash deploy.sh               # clone 出来没带执行位时这么跑
```

| 选项 | 作用 |
|---|---|
| `-b, --branch <分支>` | 更新到指定分支；本地没有就按 `origin/<分支>` 建跟踪分支 |
| `--no-update` | 跳过「更新代码」 |
| `--build` / `--no-build` | 要不要重建镜像（不给就在交互时问；非终端时默认不重建） |
| `-y, --yes` | 不问任何问题：当前分支、不重建镜像 |
| `-t, --timeout <秒>` | 等服务健康的超时，默认 120 秒 |

脚本做四件事：

1. **更新代码**：`git fetch --prune origin` → 切分支 → `git merge --ff-only origin/<分支>`。
   - 工作区有未提交的改动 → **停下报错**，脚本不动它（部署机上的改动该由人决定怎么办）；
   - 本地和远端分叉 → **停下报错**，不自动造合并提交；
   - 远端有、本地没有的分支 → 自动建跟踪分支。
2. **（可选）重建镜像**：`docker compose up -d --build`。
   页面和 JS 是靠 `./:/app:ro` 挂进容器的，**只改页面 / JS 不用重建**，重启就够；
   只有 `Dockerfile` / `docker-compose.yml` 变了才需要重建。脚本会看这次更新有没有动过
   这两个文件，动过就提醒加 `--build`。
3. **重启服务**：有容器就 `docker compose restart`；没有容器就 `docker compose up -d`。
   刚重建过镜像就跳过这步（容器已经是新的）。
4. **验收**：等容器 `healthy`（默认最多 120 秒），再在容器里问一次 `/version`。
   拿不到就把容器最近 50 行日志打出来，并以非零码退出。

脚本不碰 `.env`（曲库凭据）也不碰 `data/`（房间快照、SQLite）——那两样不是代码，
脚本没有替它们做决定的道理。

脚本只管 compose 路径（路径 A）；[路径 B](#路径-bdocker不用-compose)（直接敲 `docker`）还是自己敲命令。

### 脚本更新自己会不会把自己跑坏

不会：第一步就 `git pull`，而拉下来的新版本可能正好改了这个脚本。bash 是边执行边读文件的
（文件在执行途中变了，后面的指令会读歪），所以脚本开头先把**自己复制到临时文件**，
从副本继续跑 —— 原文件被 git 改动时，跑着的那份不受影响。

### 脚本里踩过的两个坑（已修，测试守着）

- **bash 3.2 + 中文标点**：变量后面紧跟中文时必须写 `${VAR}`。bash 3.2 在 UTF-8 locale 下
  会把 `$health，` 当成一个叫 `health，` 的变量，报 `unbound variable`。
- **bash 3.2 没有的东西**：关联数组、`mapfile`、`${x,,}` 一个都不用（macOS 自带还是 3.2）。

测试：`node --test test/deploy-script.test.mjs`（只查脚本本身，不碰 docker）。

---

## 重启 / 升级 / 停掉

```bash
# 重启（改完 .env / 页面文件后）
docker compose restart          # 路径 A
docker restart sa-cold          # 路径 B

# 升级代码
docker compose up -d --build    # 路径 A：重新 build 并重建容器
docker build -t guess-the-song:cold . && docker rm -f sa-cold && docker run …   # 路径 B

# 停掉
docker compose down             # 路径 A（加 -v 连同数据卷一起删）
docker rm -f sa-cold            # 路径 B
```

---

## 健康检查

- `Dockerfile` 的 `HEALTHCHECK` 和 compose 的 `healthcheck` 都打 `http://127.0.0.1:8765/version`（不是 `/`：
  页面改版不会误报 unhealthy，服务真的起来了才会 200）。
- 自己查：`docker inspect --format '{{.State.Health.Status}}' <容器名>` → `healthy`。
- 手工探活：`curl -sS http://127.0.0.1:<宿主端口>/version` → `{"version":"…"}`。

---

## 实跑踩到的坑

1. **只建房不落盘，重启后房间没了（已修复）。**
   现象：`POST /api/room` 成功返回 `roomId`，但此时数据库里没有这个房间；
   `docker compose restart` 之后 `GET /api/room/<rid>/state` 返回 `{"error":"房间不存在（可能服务重启了）"}`，
   日志里也没有「接回了 N 个房间」。
   原因：建房那一支（`js/room/router.mjs` 的建房间分支）没有调 `ctx.save(room)`，
   要等一次「有变更」的操作（join / ready / chat / loaded …，`changed` 为真）才会攒脏落盘。
   修复（2026-11-29，提交 `ec886e5`）：建房分支补一次 `ctx.save(room)`（口径与统一落盘点同形），
   **建房即落盘**，不再需要「再让第二个玩家 join 一次」这个 workaround。
   影响面（修复前）：**只有一个房主的房间，重启即丢**。

2. **不要用第二个进程直接开同一个 SQLite 文件去「看一眼」。**
   现象：我用 `node -e "…DatabaseSync('./data/guess-the-song.db')…"` 查库，结果服务重启后房间也没了；
   `docker exec` 里查容器里那个文件同样危险。原因是 SQLite 处于 WAL 模式：
   第二个连接打开/关闭时会删掉 `-wal` / `-shm`，服务端还没 checkpoint 的数据就此消失
   （`docker exec` 里能看到服务进程的 fd 指向 `guess-the-song.db-wal (deleted)`）。
   解法：**只在服务停掉之后查库**；要在线看，先把 `guess-the-song.db`、`-wal`、`-shm` 三个文件一起 `cp` 到别处再开。

3. **`/app` 只读挂载 + `/app/data` 可写挂载，缺一不可。**
   现象（按坑 1 排查时顺手确认）：`docker-compose.yml` 里 `./:/app:ro` 让整个目录只读，
   如果没有单独挂 `./data:/app/data`，`openStore` 打不开库，容器会以
   `[启动失败] 打不开数据库 …` 退出 1（容器起来就退）。

4. **落盘文件的属主是 root。**
   `Dockerfile` 用非 root 的 `node` 用户跑，但 `docker-compose.yml` 里 `user: "0:0"` 覆盖了它，
   所以 `./data/` 里的文件属主是 root。删不掉的时候用 `sudo rm`（或改 compose 的 `user`）。

5. **首次 `healthy` 要等约 30 秒。** healthcheck 间隔是 30 秒、`start_period` 5 秒，
   刚 `up` 完看到 `starting` 是正常的，别当部署失败。

6. **宿主的 8765 端口。** compose 里 `ports` 左边就是宿主端口，被占就换一个（本次改成 `18780`）。
   `docker run -p 127.0.0.1:18781:8765` 同理。

7. **macOS 上 `/tmp` 是 `/private/tmp` 的软链。** Docker Desktop 的绑定挂载实测能跑通（本次就是这么跑的），
   但换台机器/换 CI 建议放在 `~/` 下面更稳。

---

## 验收清单（本次实跑全过）

```bash
docker compose ps                                        # STATUS: Up … (healthy)
docker inspect --format '{{.State.Health.Status}}' guess-the-song   # healthy
curl -sS http://127.0.0.1:18780/version                   # {"version":"0.1.0"}
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18780/   # 200
curl -sS http://127.0.0.1:18780/dav/config                # configured=true
# 重启前后房间快照一致（同一个 roomId）
docker logs guess-the-song | grep '已启动'
```
