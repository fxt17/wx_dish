// 所有读写通过服务端身份与成员校验。客户端不能指定用户身份或改写厨房元信息。
const crypto = require("crypto");
const LISTS = ["dishes", "ingredients", "consumeList", "shortageList", "orderList", "dishCategories", "ingredientCategories"];
function snapshot(kitchen) {
  const data = {};
  for (const key of LISTS) {
    if (kitchen[key] !== undefined && !Array.isArray(kitchen[key])) throw new Error(`厨房字段异常：${key}`);
    data[key] = kitchen[key] || [];
  }
  data.randomDishSettings = kitchen.randomDishSettings || null;
  return data;
}
function validate(data) {
  if (!data || typeof data !== "object" || !LISTS.every(key => Array.isArray(data[key]))) throw new Error("同步数据不完整");
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > 700 * 1024) throw new Error("厨房数据过大，暂无法同步");
  for (const [key, id] of [["dishes", "dishId"], ["ingredients", "ingredientId"]]) {
    const seen = new Set();
    for (const row of data[key]) {
      if (!row || !["number", "string"].includes(typeof row[id]) || !String(row[id]) || seen.has(String(row[id]))) throw new Error(`${key} 存在无效或重复编号`);
      seen.add(String(row[id]));
    }
  }
  for (const key of ["consumeList", "shortageList", "orderList"]) {
    if (!data[key].every(row => row && typeof row === "object" && !Array.isArray(row))) throw new Error(`${key} 格式异常`);
  }
  for (const key of ["dishCategories", "ingredientCategories"]) {
    if (!data[key].every(x => typeof x === "string" && x.trim() && x.length <= 100) || new Set(data[key]).size !== data[key].length) throw new Error("分类格式异常");
  }
  if (data.randomDishSettings !== null && (!data.randomDishSettings || data.randomDishSettings.version !== 1 || !Array.isArray(data.randomDishSettings.rules))) throw new Error("骰子设置格式异常");
  // 拒绝数据库特殊字段，防止客户端把业务内容解释为更新指令。
  function check(value) {
    if (!value || typeof value !== "object") return;
    for (const key of Object.keys(value)) {
      if (key.startsWith("$") || key.includes(".") || ["__proto__", "prototype", "constructor"].includes(key)) throw new Error("数据字段不合法");
      check(value[key]);
    }
  }
  check(data);
  return snapshot(data);
}

async function sync(cloud, db, event, appid, openid) {
  if (typeof event.kitchenId !== "string" || !event.kitchenId.trim()) return { ok: false, code: "INVALID_KITCHEN", message: "缺少厨房编号" };
  let incoming;
  if (event.action === "saveData") {
    try {
      if (!Number.isSafeInteger(event.revision) || event.revision < 0) throw new Error("同步版本无效");
      incoming = validate(event.data);
      const rows = [...incoming.dishes, ...incoming.ingredients, ...incoming.orderList.map(row => row.dish).filter(Boolean)];
      for (const row of rows) {
        for (const fileID of [row.dishImage, row.ingredientImage]) {
          if (typeof fileID === "string" && fileID.startsWith("cloud://") &&
            !fileID.slice(8).split("/").slice(1).join("/").startsWith(`kitchens/${encodeURIComponent(event.kitchenId)}/`)) throw new Error("图片不属于当前厨房");
        }
      }
    } catch (error) { return { ok: false, code: "INVALID_DATA", message: error.message }; }
  }
  const userId = crypto.createHash("sha256").update(`${appid}:${openid}`).digest("hex");
  let response;
  await db.runTransaction(async transaction => {
    const { data: user } = await transaction.collection("users").doc(userId).get();
    const ref = transaction.collection("kitchens").doc(event.kitchenId);
    const { data: kitchen } = await ref.get();
    if (!user || user.appid !== appid || user.openid !== openid || user.kitchenId !== event.kitchenId ||
      !kitchen || !Array.isArray(kitchen.memberIds) || !kitchen.memberIds.includes(userId)) {
      response = { ok: false, code: "NOT_MEMBER", message: "厨房关系已变化，请重新登录" };
      return;
    }
    const revision = kitchen.dataRevision === undefined ? 0 : kitchen.dataRevision;
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("厨房数据版本异常");
    const data = snapshot(kitchen);
    response = { ok: true, kitchenId: event.kitchenId, revision, data, legacy: kitchen.syncSchema !== 1 };
    if (!incoming) return;
    if (event.revision !== revision) {
      response.ok = false;
      response.code = "CONFLICT";
      response.message = "其他成员已更新厨房数据";
      return;
    }
    // 只更新业务字段，不能覆盖 memberIds、name、用户关系等元数据。
    await ref.update({ data: { ...incoming, dataRevision: revision + 1, syncSchema: 1, updatedAt: db.serverDate() } });
    response = { ok: true, kitchenId: event.kitchenId, revision: revision + 1, data: incoming, legacy: false };
  });
  // 成员授权后生成临时图片链接；存储可以保持私有，不要求所有用户可读。
  if (response.data && cloud.getTempFileURL) {
    const ids = new Set();
    const rows = [...response.data.dishes, ...response.data.ingredients, ...response.data.orderList.map(row => row.dish).filter(Boolean)];
    rows.forEach(row => [row.dishImage, row.ingredientImage].forEach(id => {
      if (typeof id === "string" && id.startsWith("cloud://") &&
        id.slice(8).split("/").slice(1).join("/").startsWith(`kitchens/${encodeURIComponent(event.kitchenId)}/`)) ids.add(id);
    }));
    response.fileURLs = {};
    const list = [...ids];
    for (let index = 0; index < list.length; index += 50) {
      try {
        const result = await cloud.getTempFileURL({ fileList: list.slice(index, index + 50).map(fileID => ({ fileID, maxAge: 3600 })) });
        (result.fileList || []).forEach(file => { if (file.tempFileURL) response.fileURLs[file.fileID] = file.tempFileURL; });
      } catch (error) { console.warn("生成厨房图片链接失败", error); }
    }
  }
  return response;
}
module.exports = { sync, snapshot, validate };
