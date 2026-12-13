# Bemby VPS Docker 部署

## 新 VPS 首次部署

1. 上传压缩包到 VPS，例如 `/root/Docker`。
2. 解压：

```bash
cd /root/Docker
unzip Bemby-docker-deploy-*.zip
cd Bemby
```

3. 创建配置文件并修改账号密码、JWT 和时区：

```bash
cp env.example .env
nano .env
```

建议至少修改：

```env
ADMIN_USERNAME=admin
ADMIN_PASSWORD=改成你的密码
JWT_SECRET=改成一串很长的随机字符
TZ=Asia/Shanghai
```

4. 启动：

```bash
docker compose up -d
```

5. 查看状态：

```bash
docker compose ps
docker compose logs -f bemby
```

## 更新已有 VPS

在原目录外解压新版，把新版里的 `backend/dist`、`backend/public`、`docker-compose.yml` 覆盖到旧目录即可。不要覆盖旧目录里的 `data`，那里保存数据库、账号会话和任务配置。

覆盖后重启：

```bash
cd /root/Docker/Bemby
docker compose up -d --force-recreate
```

## 包内目录说明

- `docker-compose.yml`：Docker Compose 启动文件。
- `env.example`：环境变量模板。
- `backend/dist`：后端编译后的运行代码。
- `backend/public`：前端页面静态文件。
- `data`：数据库目录，首次部署为空，运行后自动生成数据。
