const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Notion プロパティビルダー -------------------------------------------
export const title = (v) => ({ title: [{ text: { content: String(v ?? "").slice(0, 2000) } }] });
export const select = (name) => (name ? { select: { name } } : { select: null });
export const status = (name) => (name ? { status: { name } } : undefined);
export const relation = (ids) => ({ relation: (ids || []).filter(Boolean).map((id) => ({ id })) });

// 文字列を 2000 文字ごとのチャンクに分割する（Notion API の 2000 文字制限対策）
export const chunkText = (str, size = 2000) => {
  if (!str) return [];
  const chunks = [];
  for (let i = 0; i < str.length; i += size) {
    chunks.push(str.slice(i, i + size));
  }
  return chunks;
};

// 2000文字を超える場合は分割して配列で渡す
export const richText = (v) => {
  const textStr = String(v ?? "");
  const chunks = chunkText(textStr, 2000);
  return {
    rich_text: chunks.map(chunk => ({
      text: { content: chunk }
    }))
  };
};

// --- Notion プロパティ抽出用ヘルパー ---------------------------------------
export const extractTitle = (property) => {
  if (!property || !Array.isArray(property.title)) return "";
  return property.title.map((t) => t.plain_text).join("");
};

export const extractRichText = (property) => {
  if (!property || !Array.isArray(property.rich_text)) return "";
  return property.rich_text.map((t) => t.plain_text).join("");
};

export const extractStatus = (property) => {
  return property && property.status ? property.status.name : null;
};

export const extractSelect = (property) => {
  return property && property.select ? property.select.name : null;
};

// --- マンダラ要素（個別レコード）登録ロジック ------------------------------

/**
 * 大目標（盤面の親）レコードを作成する
 */
export async function createRootElement(notionClient, { 内容, 種別, ポジション, chartName, boardJson, statusVal }, elementDbId) {
  const properties = {
    "内容": title(内容),
    "種別": select(種別),
    "ポジション": select(ポジション),
    "メモ": richText(chartName),       // チャート全体のタイトルを「メモ」に格納
    "盤面JSON": richText(boardJson),  // 盤面JSON文字列を格納
  };
  const defaultStatus = process.env.CHART_STATUS || "進行中";
  const st = status(statusVal || defaultStatus);
  if (st) properties["ステータス"] = st;

  const res = await notionClient.pages.create({ parent: { database_id: elementDbId }, properties });
  return res.id;
}

/**
 * 中目標・小目標の個別レコードを作成する
 */
export async function createElement(notionClient, { 内容, 種別, ポジション, parentId, 分類 }, elementDbId) {
  if (!内容) return null; // 空の内容は登録しない

  const properties = {
    "内容": title(内容),
    "種別": select(種別),
    "ポジション": select(ポジション),
    "親要素": relation(parentId ? [parentId] : []),
    "分類": select(分類),
  };
  const res = await notionClient.pages.create({ parent: { database_id: elementDbId }, properties });
  return res.id;
}

/**
 * 親ID（大目標ID）を根として、中目標・小目標のみを作成する (新規作成非同期処理用)
 */
export async function importChildrenOnly(notionClient, rootId, bigGoalText, rawElements, elementDbId) {
  const byKind = (k) => rawElements.filter((e) => e["種別"] === k);
  const nameToId = new Map();
  nameToId.set(bigGoalText, rootId);
  let count = 0;

  // 1) 中目標の作成（親＝大目標ID）
  for (const el of byKind("中目標")) {
    const parentId = nameToId.get(el["親"]) || null;
    const id = await createElement(notionClient, { ...el, parentId, 分類: el["分類"] }, elementDbId);
    if (id) {
      nameToId.set(el["内容"], id);
      count++;
    }
    await sleep(120);
  }

  // 2) 小目標の作成（親＝中目標のID）
  for (const el of byKind("小目標")) {
    const parentId = nameToId.get(el["親"]) || null;
    const id = await createElement(notionClient, { ...el, parentId, 分類: el["分類"] }, elementDbId);
    if (id) {
      count++;
    }
    await sleep(120);
  }
  return count;
}

/**
 * 自己参照リレーションを芋づる式に辿って、大目標に紐づく中目標・小目標を特定し、一括アーカイブする
 */
export async function deleteChildElements(notionClient, rootId) {
  let count = 0;
  try {
    const rootPage = await notionClient.pages.retrieve({ page_id: rootId });
    const midRelations = rootPage.properties["子要素"]?.relation || [];
    const midIds = midRelations.map(r => r.id);

    const allTargetIds = [...midIds];
    console.log(`🔍 Traversing relations. Found ${midIds.length} mid-level themes.`);

    for (const midId of midIds) {
      try {
        const midPage = await notionClient.pages.retrieve({ page_id: midId });
        const subRelations = midPage.properties["子要素"]?.relation || [];
        const subIds = subRelations.map(r => r.id);
        allTargetIds.push(...subIds);
      } catch (e) {
        console.warn(`⚠️ Mid element ${midId} retrieve failed (already deleted?):`, e.message);
      }
      await sleep(80);
    }

    console.log(`⏳ Archiving ${allTargetIds.length} child elements (mid + sub)...`);
    for (const pageId of allTargetIds) {
      try {
        await notionClient.pages.update({
          page_id: pageId,
          archived: true
        });
        count++;
      } catch (e) {
        console.warn(`⚠️ Page ${pageId} archive failed:`, e.message);
      }
      await sleep(100);
    }
  } catch (err) {
    console.error("❌ Failed to resolve elements for deletion:", err.message);
    throw err;
  }
  return count;
}

/**
 * 大目標IDに紐づくすべての中目標と小目標のページを一括クエリする
 */
export async function fetchExistingChartElements(notionClient, rootId, elementDbId) {
  const midPages = [];
  const subPages = [];
  
  try {
    // 1) 親要素が大目標IDであるページ（中目標）をすべて取得
    const midRes = await notionClient.databases.query({
      database_id: elementDbId,
      filter: {
        property: "親要素",
        relation: {
          contains: rootId
        }
      }
    });
    midPages.push(...midRes.results);
    
    const midIds = midRes.results.map(p => p.id);
    
    // 2) 親要素がいずれかの中目標IDであるページ（小目標）をすべて取得
    if (midIds.length > 0) {
      const subRes = await notionClient.databases.query({
        database_id: elementDbId,
        filter: {
          or: midIds.map(midId => ({
            property: "親要素",
            relation: {
              contains: midId
            }
          }))
        }
      });
      subPages.push(...subRes.results);
    }
  } catch (err) {
    console.error("❌ Failed to fetch existing chart elements:", err.message);
  }
  
  return { midPages, subPages };
}

/**
 * 大目標配下の要素をスマート差分更新（PATCH）する
 */
export async function smartUpdateElements(notionClient, rootId, rawElements, elementDbId) {
  // 1) 既存要素の取得
  const { midPages, subPages } = await fetchExistingChartElements(notionClient, rootId, elementDbId);
  
  // 2) マップ構築
  const midMap = new Map(); // pos -> { id, content }
  const subMap = new Map(); // parentPos_subPos -> { id, content, parentId }
  
  midPages.forEach(page => {
    const pos = page.properties["ポジション"]?.select?.name;
    if (pos) {
      midMap.set(pos, {
        id: page.id,
        content: extractTitle(page.properties["内容"]),
        classification: extractSelect(page.properties["分類"])
      });
    }
  });

  subPages.forEach(page => {
    const pos = page.properties["ポジション"]?.select?.name;
    const parentRelation = page.properties["親要素"]?.relation || [];
    const parentId = parentRelation[0]?.id;
    
    let parentPos = null;
    for (const [mPos, mData] of midMap.entries()) {
      if (mData.id === parentId) {
        parentPos = mPos;
        break;
      }
    }
    
    if (pos && parentPos) {
      const key = `${parentPos}_${pos}`;
      subMap.set(key, {
        id: page.id,
        content: extractTitle(page.properties["内容"]),
        parentId: parentId,
        classification: extractSelect(page.properties["分類"])
      });
    }
  });

  let updatedCount = 0;
  let createdCount = 0;
  let deletedCount = 0;

  // 3) 中目標の差分更新
  const midElements = rawElements.filter(e => e["種別"] === "中目標");
  const midPosToNewId = new Map(); // pos -> ID (新規作成した場合のID追跡用)

  for (const el of midElements) {
    const pos = el["ポジション"];
    const existing = midMap.get(pos);
    
    if (existing) {
      midPosToNewId.set(pos, existing.id);
      // 内容または分類に変更がある場合のみ更新
      if (existing.content !== el["内容"] || existing.classification !== el["分類"]) {
        await notionClient.pages.update({
          page_id: existing.id,
          properties: {
            "内容": title(el["内容"]),
            "分類": select(el["分類"])
          }
        });
        updatedCount++;
        await sleep(100);
      }
    } else {
      // 存在しない場合は新規作成
      const newId = await createElement(notionClient, {
        内容: el["内容"],
        種別: "中目標",
        ポジション: pos,
        parentId: rootId,
        分類: el["分類"]
      }, elementDbId);
      if (newId) {
        midPosToNewId.set(pos, newId);
        createdCount++;
      }
      await sleep(120);
    }
  }

  // 4) 小目標の差分更新
  const subElements = rawElements.filter(e => e["種別"] === "小目標");
  
  for (const el of subElements) {
    const pos = el["ポジション"];
    const parentPos = el["parentPos"];
    const key = `${parentPos}_${pos}`;
    const existing = subMap.get(key);
    
    // 親中目標のIDを取得
    const parentId = midPosToNewId.get(parentPos) || null;
    
    if (existing) {
      // 内容、親関係、または分類に変更がある場合のみ更新
      if (existing.content !== el["内容"] || existing.parentId !== parentId || existing.classification !== el["分類"]) {
        const props = {
          "内容": title(el["内容"]),
          "分類": select(el["分類"])
        };
        if (existing.parentId !== parentId && parentId) {
          props["親要素"] = relation([parentId]);
        }
        await notionClient.pages.update({
          page_id: existing.id,
          properties: props
        });
        updatedCount++;
        await sleep(100);
      }
    } else {
      // 存在しない場合は新規作成
      if (parentId) {
        await createElement(notionClient, {
          内容: el["内容"],
          種別: "小目標",
          ポジション: pos,
          parentId: parentId,
          分類: el["分類"]
        }, elementDbId);
        createdCount++;
        await sleep(120);
      }
    }
  }

  // 5) 余分な中目標・小目標のクリーンアップ（基本的には発生しないはずだが、余分なものがあればアーカイブ）
  const newMidPosSet = new Set(midElements.map(e => e["ポジション"]));
  for (const [pos, mData] of midMap.entries()) {
    if (!newMidPosSet.has(pos)) {
      await notionClient.pages.update({
        page_id: mData.id,
        archived: true
      });
      deletedCount++;
      await sleep(100);
    }
  }

  const newSubKeys = new Set(subElements.map(e => `${e["parentPos"]}_${e["ポジション"]}`));
  for (const [key, sData] of subMap.entries()) {
    if (!newSubKeys.has(key)) {
      await notionClient.pages.update({
        page_id: sData.id,
        archived: true
      });
      deletedCount++;
      await sleep(100);
    }
  }

  console.log(`✅ [SmartSync] Done. Updated: ${updatedCount}, Created: ${createdCount}, Deleted: ${deletedCount}`);
  return { updatedCount, createdCount, deletedCount };
}

/**
 * 要素データベースに「分類」プロパティ（セレクト型）が存在するか確認し、なければ自動追加します。
 */
export async function ensureClassificationProperty(notionClient, elementDbId) {
  try {
    const db = await notionClient.databases.retrieve({ database_id: elementDbId });
    if (db.properties["分類"]) {
      return; // 既に存在する場合は何もしない
    }

    console.log(`📡 Adding '分類' (select) property to element database: ${elementDbId}`);
    await notionClient.databases.update({
      database_id: elementDbId,
      properties: {
        "分類": {
          select: {
            options: [
              { name: "プロジェクト", color: "blue" },
              { name: "エリア", color: "green" },
              { name: "習慣", color: "orange" }
            ]
          }
        }
      }
    });
    console.log(`✅ Successfully added '分類' property.`);
  } catch (err) {
    console.error("⚠️ Failed to ensure '分類' property in database:", err.message);
  }
}
