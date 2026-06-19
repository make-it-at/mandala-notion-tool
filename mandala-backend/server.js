import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { Client } from "@notionhq/client";
import path from "path";
import { fileURLToPath } from "url";

// 外部モジュールからインポート
import { TaskQueue } from "./taskQueue.js";
import {
  extractTitle,
  extractRichText,
  extractStatus,
  extractSelect,
  createRootElement,
  importChildrenOnly,
  fetchExistingChartElements,
  smartUpdateElements,
  title,
  richText,
  status,
  ensureClassificationProperty
} from "./notionService.js";

dotenv.config();

const {
  NOTION_TOKEN,
  MANDALA_ELEMENT_DB_ID,
  PORT = 8787,
  CORS_ORIGIN = "*",
} = process.env;

if (!MANDALA_ELEMENT_DB_ID) {
  console.warn("⚠️ MANDALA_ELEMENT_DB_ID が未設定です。起動はしますが、Notion接続時にエラーになる可能性があります。");
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: "2mb" })); // JSONサイズの上限を2MBに拡張
app.use(cors({ origin: CORS_ORIGIN === "*" ? true : CORS_ORIGIN.split(",").map((s) => s.trim()) }));

// フロントエンドの静的ファイル配信
app.use(express.static(__dirname));

// ルートアクセスでマンダラツールを表示 (正本一本化：mandala-tool.htmlを直接配信)
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "mandala-tool.html"));
});

// --- Notion クライアント動的生成ミドルウェア ----------------------------------
app.use((req, res, next) => {
  if (req.path === "/health") {
    return next();
  }
  const token = req.headers["x-notion-token"] || NOTION_TOKEN;
  if (!token) {
    return res.status(401).json({ error: "Notion統合トークン(APIキー)が設定されていません。設定画面から入力してください。" });
  }
  req.notion = new Client({ auth: token });
  next();
});

const queue = new TaskQueue();

// --- ルート ---------------------------------------------------------------
app.get("/health", (_req, res) => res.json({ ok: true }));

// 既存マンダラ一覧の取得
app.get("/mandala", async (req, res) => {
  try {
    const elementDbId = req.query.dataSourceElement || MANDALA_ELEMENT_DB_ID;
    if (!elementDbId) {
      return res.status(400).json({ error: "MANDALA_ELEMENT_DB_ID が設定されていません" });
    }

    await ensureClassificationProperty(req.notion, elementDbId);

    const response = await req.notion.databases.query({
      database_id: elementDbId,
      filter: {
        property: "種別",
        select: {
          equals: "大目標"
        }
      },
      sorts: [
        {
          timestamp: "created_time",
          direction: "descending",
        },
      ],
    });

    const charts = response.results.map((page) => {
      const props = page.properties;
      return {
        id: page.id,
        chartName: extractRichText(props["メモ"]),
        bigGoal: extractTitle(props["内容"]),
        status: extractStatus(props["ステータス"]),
        createdAt: page.created_time,
      };
    });

    res.json({ ok: true, charts });
  } catch (err) {
    console.error("❌ list error:", err.body || err.message);
    res.status(500).json({ error: err.message, detail: err.body || null });
  }
});

// 特定のマンダラ詳細（大目標レコードからJSONを復元）
app.get("/mandala/:pageId", async (req, res) => {
  try {
    const { pageId } = req.params;
    const page = await req.notion.pages.retrieve({ page_id: pageId });
    const props = page.properties;

    const boardJsonStr = extractRichText(props["盤面JSON"]);
    let boardState = null;
    if (boardJsonStr) {
      try {
        boardState = JSON.parse(boardJsonStr);
      } catch (e) {
        console.error("❌ JSON parse error for board state:", e.message);
      }
    }

    const elementDbId = req.query.dataSourceElement || MANDALA_ELEMENT_DB_ID;
    const elementMap = {};
    const classificationMap = {};
    elementMap["中央:中央"] = pageId;
    classificationMap["中央:中央"] = extractSelect(page.properties["分類"]);

    if (elementDbId) {
      await ensureClassificationProperty(req.notion, elementDbId);
    }

    // Notion側の個別レコードの変更を盤面JSONデータにマージする（真の双方向同期）
    if (boardState && elementDbId) {
      const bigGoalText = extractTitle(props["内容"]);
      boardState.bigGoal = bigGoalText; // 大目標を更新
      boardState.chartName = extractRichText(props["メモ"]) || boardState.chartName; // チャートタイトルを更新

      // 既存の子要素を取得
      const { midPages, subPages } = await fetchExistingChartElements(req.notion, pageId, elementDbId);
      
      const midMap = new Map(); // pos -> { id, content }
      midPages.forEach(pPage => {
        const pos = pPage.properties["ポジション"]?.select?.name;
        if (pos) {
          elementMap[`${pos}:中央`] = pPage.id;
          classificationMap[`${pos}:中央`] = extractSelect(pPage.properties["分類"]);
          midMap.set(pos, {
            id: pPage.id,
            content: extractTitle(pPage.properties["内容"])
          });
          // JSONの中目標名を同期
          const th = boardState.themes.find(t => t.pos === pos);
          if (th) {
            th.name = extractTitle(pPage.properties["内容"]);
          }
        }
      });

      subPages.forEach(sPage => {
        const pos = sPage.properties["ポジション"]?.select?.name;
        const parentRelation = sPage.properties["親要素"]?.relation || [];
        const parentId = parentRelation[0]?.id;
        
        let parentPos = null;
        for (const [mPos, mData] of midMap.entries()) {
          if (mData.id === parentId) {
            parentPos = mPos;
            break;
          }
        }
        
        if (pos && parentPos) {
          elementMap[`${parentPos}:${pos}`] = sPage.id;
          classificationMap[`${parentPos}:${pos}`] = extractSelect(sPage.properties["分類"]);
          const content = extractTitle(sPage.properties["内容"]);
          // JSONの小目標名を同期
          const th = boardState.themes.find(t => t.pos === parentPos);
          if (th && th.subs) {
            th.subs[pos] = content;
          }
        }
      });
    }

    res.json({
      ok: true,
      chart: {
        id: page.id,
        chartName: extractRichText(props["メモ"]),
        bigGoal: extractTitle(props["内容"]),
        status: extractStatus(props["ステータス"]),
        state: boardState,
      },
      elementMap,
      classificationMap
    });
  } catch (err) {
    console.error("❌ get error:", err.body || err.message);
    res.status(500).json({ error: err.message, detail: err.body || null });
  }
});

// 新規マンダラチャートの保存 (大目標のみ即時作成し、中目標・小目標の展開は非同期)
app.post("/mandala", async (req, res) => {
  try {
    const payload = req.body;
    if (!payload || !payload.chart) {
      return res.status(400).json({ error: "payload.chart がありません" });
    }
    if (!Array.isArray(payload.elements)) {
      return res.status(400).json({ error: "payload.elements がありません" });
    }

    const elementDbId = payload.dataSourceElement || MANDALA_ELEMENT_DB_ID;
    if (!elementDbId) {
      return res.status(400).json({ error: "MANDALA_ELEMENT_DB_ID が設定されていません" });
    }

    await ensureClassificationProperty(req.notion, elementDbId);

    const { チャート名, 大目標, 盤面JSON } = payload.chart;

    console.log(`⏳ Creating Root Element (大目標)...`);
    // 1) 大目標レコードを即時作成
    const rootId = await createRootElement(req.notion, {
      内容: 大目標,
      種別: "大目標",
      ポジション: "中央",
      chartName: チャート名,
      boardJson: 盤面JSON,
      statusVal: payload.status
    }, elementDbId);

    console.log(`✅ Root Element created: ${rootId}. Queueing children creation...`);

    // 2) 中目標・小目標の作成を非同期タスクキューに登録
    const notionClient = req.notion;
    queue.enqueue(rootId, async () => {
      console.log(`⏳ [Async] Rebuilding child elements for root: ${rootId}...`);
      const count = await importChildrenOnly(notionClient, rootId, 大目標, payload.elements, elementDbId);
      console.log(`✅ [Async] Child elements created: ${count} elements`);
    });

    // 3) 即座にレスポンスを返す（フロントエンドを待たせない）
    res.json({ 
      ok: true, 
      chartId: rootId, 
      chartName: チャート名, 
      elementsCreated: 1 // 即時レスポンスなので親レコードの1のみ
    });
  } catch (err) {
    console.error("❌ create error:", err.body || err.message);
    res.status(500).json({ error: err.message, detail: err.body || null });
  }
});

// 既存マンダラチャートの上書き保存 (大目標の即時更新と、子要素の非同期差分更新)
app.patch("/mandala/:pageId", async (req, res) => {
  try {
    const { pageId } = req.params;
    const payload = req.body;
    
    if (!payload || !payload.chart) {
      return res.status(400).json({ error: "payload.chart がありません" });
    }
    if (!Array.isArray(payload.elements)) {
      return res.status(400).json({ error: "payload.elements がありません" });
    }

    const elementDbId = payload.dataSourceElement || MANDALA_ELEMENT_DB_ID;
    if (!elementDbId) {
      return res.status(400).json({ error: "MANDALA_ELEMENT_DB_ID が設定されていません" });
    }

    await ensureClassificationProperty(req.notion, elementDbId);

    const { チャート名, 大目標, 盤面JSON } = payload.chart;

    // 1) 大目標（親レコード）の同期更新
    const properties = {
      "内容": title(大目標),
      "メモ": richText(チャート名),
      "盤面JSON": richText(盤面JSON),
    };

    if (payload.status) {
      const st = status(payload.status);
      if (st) properties["ステータス"] = st;
    }

    await req.notion.pages.update({
      page_id: pageId,
      properties,
    });
    console.log(`✅ Root Element (大目標) updated: ${pageId}. Queueing smart sync...`);

    // 2) 子要素のスマート差分更新を非同期タスクキューに登録
    const notionClient = req.notion;
    queue.enqueue(pageId, async () => {
      console.log(`⏳ [Async] Starting smart sync for root: ${pageId}...`);
      const result = await smartUpdateElements(notionClient, pageId, payload.elements, elementDbId);
      console.log(`✅ [Async] Smart sync completed: updated=${result.updatedCount}, created=${result.createdCount}, deleted=${result.deletedCount}`);
    });

    // 3) 即座にレスポンスを返す（フロントエンドを待たせない）
    res.json({ 
      ok: true, 
      chartId: pageId, 
      chartName: チャート名, 
      elementsCreated: 1 
    });
  } catch (err) {
    console.error("❌ update error:", err.body || err.message);
    res.status(500).json({ error: err.message, detail: err.body || null });
  }
});

// --- ToDo (タスク) 自動連携API ---------------------------------------

// 要素（マス）に紐づくタスク一覧を取得
app.get("/mandala-elements/:elementId/tasks", async (req, res) => {
  const { elementId } = req.params;
  const { taskDbId, relationProp, orderProp } = req.query;

  const dbId = taskDbId || process.env.NOTION_TASK_DB_ID;
  const relProp = relationProp || process.env.NOTION_TASK_RELATION_PROPERTY || "マンダラ要素";
  const ordProp = orderProp || "順序";

  if (!dbId) {
    return res.status(400).json({ error: "タスク管理DB IDが指定されていません。接続設定を確認してください。" });
  }

  try {
    let response;
    try {
      // 1) 指定された順序プロパティ（ordProp）昇順でソートして取得を試みる
      response = await req.notion.databases.query({
        database_id: dbId,
        filter: {
          property: relProp,
          relation: {
            contains: elementId
          }
        },
        sorts: [
          {
            property: ordProp,
            direction: "ascending"
          }
        ]
      });
    } catch (sortError) {
      // 2) 順序プロパティがない（古いDBなど）場合は、ソート指定なし（デフォルト）で再取得
      console.warn(`⚠️ プロパティ ${ordProp} によるソートに失敗しました。ソートなしで再取得します:`, sortError.message);
      response = await req.notion.databases.query({
        database_id: dbId,
        filter: {
          property: relProp,
          relation: {
            contains: elementId
          }
        }
      });
    }

    const tasks = response.results.map(page => {
      // タイトル（Name, 名前, タスク名などのtitle型プロパティを探す）
      let title = "";
      for (const prop of Object.values(page.properties)) {
        if (prop.type === 'title') {
          title = prop.title.map(t => t.plain_text).join("");
          break;
        }
      }

      // 完了ステータスの取得（checkbox または status）
      let completed = false;
      for (const [key, prop] of Object.entries(page.properties)) {
        if (prop.type === 'checkbox' && (key === '完了' || key === 'Done' || key.toLowerCase().includes('complete'))) {
          completed = prop.checkbox;
          break;
        }
        if (prop.type === 'status' && (key === 'ステータス' || key === 'Status' || key.toLowerCase().includes('status'))) {
          completed = prop.status?.name === '完了' || prop.status?.name === 'Done';
          break;
        }
      }

      // 順序値の取得
      let order = null;
      if (page.properties[ordProp] && page.properties[ordProp].type === 'number') {
        order = page.properties[ordProp].number;
      }

      return {
        id: page.id,
        title,
        completed,
        order
      };
    });

    // 順序プロパティの存在確認 (タスクが1つ以上ある場合、1件目のプロパティ構造で判断)
    let isOrderPropExist = false;
    if (response.results.length > 0) {
      const firstPage = response.results[0];
      if (firstPage.properties[ordProp] && firstPage.properties[ordProp].type === 'number') {
        isOrderPropExist = true;
      }
    }

    // 順序プロパティが存在する場合のみ、不整合を検知して自動同期を行う
    if (isOrderPropExist) {
      // 1から始まる綺麗な連番（1, 2, 3...）になっているか判定（歯抜け、重複、未設定の検知）
      let needsSync = false;
      for (let i = 0; i < tasks.length; i++) {
        if (tasks[i].order !== i + 1) {
          needsSync = true;
          break;
        }
      }

      if (needsSync) {
        // 順序が null のものは末尾にしてソート
        tasks.sort((a, b) => {
          if (a.order === null && b.order === null) return 0;
          if (a.order === null) return 1;
          if (b.order === null) return -1;
          return a.order - b.order;
        });

        const updates = [];
        tasks.forEach((task, index) => {
          const newOrder = index + 1;
          if (task.order !== newOrder) {
            task.order = newOrder; // メモリ上の値を即座に補正してレスポンスに反映
            updates.push({ id: task.id, order: newOrder });
          }
        });

        if (updates.length > 0) {
          console.log(`🔄 [Sync] Detected order inconsistency in element ${elementId}. Syncing ${updates.length} tasks back to Notion.`);
          const notionClient = req.notion;
          // バックグラウンドで非同期にNotion側の値を同期
          (async () => {
            try {
              const promises = updates.map(item => {
                return notionClient.pages.update({
                  page_id: item.id,
                  properties: {
                    [ordProp]: {
                      number: item.order
                    }
                  }
                });
              });
              await Promise.all(promises);
              console.log(`✅ [Sync] Successfully synced task orders for element ${elementId}`);
            } catch (syncErr) {
              console.error(`❌ [Sync] Failed to sync task orders for element ${elementId}:`, syncErr.message);
            }
          })();
        }
      }
    }

    res.json({ tasks });
  } catch (error) {
    console.error("❌ タスク取得エラー:", error);
    res.status(500).json({ error: error.message });
  }
});

// 要素に紐づく新規タスクを作成
app.post("/mandala-elements/:elementId/tasks", async (req, res) => {
  const { elementId } = req.params;
  const { title } = req.body;
  const { taskDbId, relationProp, titleProp, orderProp } = req.query;

  const dbId = taskDbId || process.env.NOTION_TASK_DB_ID;
  const relProp = relationProp || process.env.NOTION_TASK_RELATION_PROPERTY || "マンダラ要素";
  const nameProp = titleProp || process.env.NOTION_TASK_TITLE_PROPERTY || "タスク名";
  const ordProp = orderProp || "順序";

  if (!dbId) {
    return res.status(400).json({ error: "タスク管理DB IDが指定されていません。接続設定を確認してください。" });
  }
  if (!title) {
    return res.status(400).json({ error: "タスク名が指定されていません。" });
  }

  try {
    const db = await req.notion.databases.retrieve({ database_id: dbId });
    const actualTitlePropName = Object.keys(db.properties).find(k => db.properties[k].type === 'title') || nameProp;

    // 既存のタスクの順序最大値を取得する
    let maxOrder = 0;
    try {
      const existingTasksRes = await req.notion.databases.query({
        database_id: dbId,
        filter: {
          property: relProp,
          relation: {
            contains: elementId
          }
        }
      });
      for (const page of existingTasksRes.results) {
        if (page.properties[ordProp] && page.properties[ordProp].type === 'number') {
          const val = page.properties[ordProp].number;
          if (typeof val === 'number' && val > maxOrder) {
            maxOrder = val;
          }
        }
      }
    } catch (err) {
      console.warn(`⚠️ 既存タスクの最大順序取得に失敗しました。デフォルト値 0 から開始します:`, err.message);
    }

    const properties = {
      [actualTitlePropName]: {
        title: [
          {
            text: {
              content: title
            }
          }
        ]
      },
      [relProp]: {
        relation: [
          {
            id: elementId
          }
        ]
      }
    };

    // 順序プロパティが存在する場合のみ設定
    if (db.properties[ordProp] && db.properties[ordProp].type === 'number') {
      properties[ordProp] = {
        number: maxOrder + 1
      };
    }

    // 初期ステータスの設定（Statusプロパティがあれば自動設定）
    for (const [key, prop] of Object.entries(db.properties)) {
      if (prop.type === 'status' && (key === 'ステータス' || key === 'Status')) {
        const opt = prop.status.options.find(o => o.name === '未着手' || o.name === 'To-do' || o.name === '未処理');
        if (opt) {
          properties[key] = {
            status: {
              id: opt.id
            }
          };
        }
      }
    }

    const newPage = await req.notion.pages.create({
      parent: { database_id: dbId },
      properties
    });

    res.json({
      task: {
        id: newPage.id,
        title,
        completed: false,
        order: db.properties[ordProp] && db.properties[ordProp].type === 'number' ? maxOrder + 1 : null
      }
    });
  } catch (error) {
    console.error("❌ タスク作成エラー:", error);
    res.status(500).json({ error: error.message });
  }
});

// ToDoの一括並び替え順序を Notion に保存する
app.patch("/tasks/reorder", async (req, res) => {
  const { orders } = req.body; // [{ id: "taskId1", order: 1 }, ...]
  const { orderProp } = req.query; // クエリパラメータからプロパティ名を受け取る
  const ordProp = orderProp || "順序";

  if (!orders || !Array.isArray(orders)) {
    return res.status(400).json({ error: "順序データ(orders配列)が指定されていません。" });
  }

  try {
    console.log(`📡 Updating task orders for ${orders.length} items using property '${ordProp}'`);
    const promises = orders.map(item => {
      return req.notion.pages.update({
        page_id: item.id,
        properties: {
          [ordProp]: {
            number: item.order
          }
        }
      });
    });

    await Promise.all(promises);
    console.log(`✅ Successfully updated orders`);
    res.json({ success: true });
  } catch (error) {
    console.error("❌ 順序更新エラー:", error);
    res.status(500).json({ error: error.message });
  }
});

// タスクの完了状態（checkbox / status）を更新
app.patch("/tasks/:taskId", async (req, res) => {
  const { taskId } = req.params;
  const { completed } = req.body;

  try {
    const page = await req.notion.pages.retrieve({ page_id: taskId });
    const properties = {};

    for (const [key, prop] of Object.entries(page.properties)) {
      if (prop.type === 'checkbox' && (key === '完了' || key === 'Done' || key.toLowerCase().includes('complete'))) {
        properties[key] = { checkbox: completed };
      }
      if (prop.type === 'status' && (key === 'ステータス' || key === 'Status' || key.toLowerCase().includes('status'))) {
        const db = await req.notion.databases.retrieve({ database_id: page.parent.database_id });
        const statusProp = db.properties[key];
        if (statusProp && statusProp.type === 'status') {
          const targetName = completed ? '完了' : '未着手';
          const opt = statusProp.status.options.find(o => o.name === targetName || o.name === (completed ? 'Done' : 'To-do'));
          if (opt) {
            properties[key] = { status: { id: opt.id } };
          }
        }
      }
    }

    await req.notion.pages.update({
      page_id: taskId,
      properties
    });

    res.json({ success: true });
  } catch (error) {
    console.error("❌ タスク更新エラー:", error);
    res.status(500).json({ error: error.message });
  }
});

// タスクの削除（アーカイブ）
app.delete("/tasks/:taskId", async (req, res) => {
  const { taskId } = req.params;

  try {
    await req.notion.pages.update({
      page_id: taskId,
      archived: true
    });
    res.json({ success: true });
  } catch (error) {
    console.error("❌ タスク削除エラー:", error);
    res.status(500).json({ error: error.message });
  }
});

// 新しいタスクデータベースを Notion 上に作成し、要素DBとの双方向リレーションを構築する
app.post("/create-task-db", async (req, res) => {
  const { parentPageId, elementDbId, taskDbName, relationProp, titleProp } = req.body;

  const elemDbId = elementDbId || process.env.MANDALA_ELEMENT_DB_ID;
  const relProp = relationProp || "マンダラ要素";
  const nameProp = titleProp || "タスク名";
  const dbName = taskDbName || "マンダラタスクDB";

  if (!parentPageId) {
    return res.status(400).json({ error: "親ページID (parentPageId) が指定されていません。チャートが保存されているか確認してください。" });
  }
  if (!elemDbId) {
    return res.status(400).json({ error: "マンダラ要素DBのIDが指定されていません。接続設定に入力するか .env を設定してください。" });
  }

  try {
    console.log(`📡 Creating task database on Notion under parent page: ${parentPageId}`);
    const newDb = await req.notion.databases.create({
      parent: {
        type: "page_id",
        page_id: parentPageId,
      },
      title: [
        {
          type: "text",
          text: {
            content: dbName,
          },
        },
      ],
      properties: {
        [nameProp]: {
          title: {},
        },
        "完了": {
          checkbox: {},
        },
        "順序": {
          number: {},
        },
        [relProp]: {
          relation: {
            database_id: elemDbId,
            type: "dual_property",
            dual_property: {
              synced_property_name: "タスク",
            },
          },
        },
      },
    });

    console.log(`✅ Successfully created Notion Task DB: ${newDb.id}`);
    res.json({
      success: true,
      taskDbId: newDb.id.replace(/-/g, ""), // ハイフンを取り除いた32桁のID
    });
  } catch (error) {
    console.error("❌ タスクデータベース作成エラー:", error);
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Mandala backend listening on http://localhost:${PORT}`);
  console.log(`   GET   /health                      — 生存確認`);
  console.log(`   GET   /mandala                     — チャート一覧取得`);
  console.log(`   GET   /mandala/:id                 — 特定のチャート取得`);
  console.log(`   POST  /mandala                     — 新規チャート保存 (非同期子要素展開付き)`);
  console.log(`   PATCH /mandala/:id                 — チャート上書き保存 (非同期スマート差分更新付き)`);
  console.log(`   GET   /mandala-elements/:id/tasks  — 特定のセルのToDo一覧取得`);
  console.log(`   POST  /mandala-elements/:id/tasks  — 特定のセルに紐づくToDo追加`);
  console.log(`   PATCH /tasks/:id                   — ToDoの完了/未完了トグル`);
  console.log(`   DELETE/tasks/:id                   — ToDoの削除`);
  console.log(`   POST  /create-task-db              — タスクDBの新規自動作成`);
  console.log(`   PATCH /tasks/reorder               — ToDoの一括順序並び替え`);
});
