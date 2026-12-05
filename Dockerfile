# 零依赖 Node 服务（静态页面 + WebDAV 代理）
FROM node:22-alpine

WORKDIR /app

# 页面 + 服务 + 共享模块（js/ 是页面和服务共用的 ES 模块）
COPY index.html solo.html bid.html serve.mjs ./
COPY css/ ./css/
COPY js/ ./js/
# server/ 是服务端拆出来的模块（4b 起：env.mjs / dav-session.mjs，4c 起还有 dav-proxy.mjs）
COPY server/ ./server/

# COPY 会保留源文件的权限位：从 NAS / 网盘传过去的文件常常是 600，
# 容器里以 node 用户运行就读不到（EACCES: permission denied, open '/app/serve.mjs'）。
# 这里统一改成全局可读，源文件权限再严也不影响。
RUN chmod 755 /app/serve.mjs /app/index.html /app/solo.html /app/bid.html \
    && chmod -R a+rX /app/js /app/css /app/server

# 容器里对外监听（默认本机服务只听 127.0.0.1）
ENV PORT=8765 \
    HOST=0.0.0.0 \
    NODE_ENV=production

EXPOSE 8765

# 数据目录：node 用户要能自己建（openStore 会 mkdir dirname(DB_PATH)）
RUN mkdir -p /app/data && chown node:node /app/data

# 阶段 8 · S8-2：服务端切片要调 ffmpeg 生成片段，镜像里必须自带（SPEC 8.4）。
# alpine 的包名就是 ffmpeg；--no-cache 别把索引包留在镜像里。
#
# 取源的小坑：官方源 dl-cdn（Fastly CDN）在部分网络下会断流、或把大包传坏
# （同一文件宿主机直连 5/5 正常，容器内直连 10 次有 4~6 次坏），
# 而 apk 下载失败不会换源重试，直接 exit 5，docker build 就红在这里。
# 所以先把镜像源顶到 /etc/apk/repositories 最前面（apk 按顺序取包），
# 装完把 repositories 还原成官方源 —— 镜像里的默认源配置不变；
# 镜像源也不通时回退官方源。
RUN set -eux; \
    cp /etc/apk/repositories /etc/apk/repositories.orig; \
    sed -i 's|https://dl-cdn.alpinelinux.org|https://mirrors.aliyun.com|g' /etc/apk/repositories; \
    apk add --no-cache ffmpeg || { cp /etc/apk/repositories.orig /etc/apk/repositories; apk add --no-cache ffmpeg; }; \
    cp /etc/apk/repositories.orig /etc/apk/repositories; \
    rm -f /etc/apk/repositories.orig

# 不用 root 跑
USER node

# 4a：健康检查改打 /version（serve.mjs 有这个路由）——比 /index.html 更能反映「服务真的起来了」，
# 而且 index.html 被页面改版影响时不会误报 unhealthy。
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/version" >/dev/null || exit 1

CMD ["sh", "-c", "ls -la /app && { [ -s serve.mjs ] || { echo 'serve.mjs 缺失或为空（文件没传上去？）'; exit 1; }; }; exec node serve.mjs"]
