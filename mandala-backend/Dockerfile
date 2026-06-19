# Node.js 公式の軽量イメージを使用
FROM node:20-slim

# アプリケーションディレクトリを作成する
WORKDIR /usr/src/app

# 依存関係（package.json と package-lock.json）をコピーする
COPY package*.json ./

# 本番環境用の依存関係のみインストール
RUN npm ci --only=production

# アプリケーションのソースをコピーする
COPY server.js index.html ./

# アプリケーションがリッスンするポート
EXPOSE 8787

# 起動コマンド
CMD [ "node", "server.js" ]
