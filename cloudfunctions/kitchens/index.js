const cloud = require("wx-server-sdk");
const crypto = require("crypto");

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
// wx-server-sdk 3.0.1：不存在的文档返回 data: null，真正的查询故障仍抛出。
const db = cloud.database({ throwOnNotFound: false });

class KitchenError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// 与 login 云函数保持相同的数据返回约定；两个云函数独立部署。
function readKitchenData(kitchen) {
  const data = { kitchenId: kitchen._id };
  for (const key of ["dishes", "ingredients", "consumeList", "shortageList", "orderList"]) {
    const value = kitchen[key];
    if (value !== undefined && !Array.isArray(value)) {
      throw new Error(`厨房数据字段异常：${key}`);
    }
    data[key] = value === undefined ? [] : value;
  }
  return data;
}

function publicResult(user, kitchen, created) {
  return {
    ok: true,
    created,
    user: {
      id: user._id,
      openid: user.openid,
      nickname: user.nickname || "微信用户",
      kitchenId: kitchen._id
    },
    kitchen: {
      id: kitchen._id,
      name: kitchen.name,
      memberCount: new Set(kitchen.memberIds).size
    },
    kitchenStatus: "BOUND",
    kitchenData: readKitchenData(kitchen),
    message: created ? "厨房创建成功" : "厨房已就绪"
  };
}

async function createKitchen(event, appid, openid) {
  const name = typeof event.name === "string" ? event.name.trim() : "";
  if (!name || Array.from(name).length > 20 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new KitchenError("INVALID_NAME", "厨房名称须为 1～20 个字符，不能包含换行或控制字符");
  }

  // 与 login 云函数保持同一套用户 ID 规则；不接收客户端指定的身份或成员列表。
  const userId = crypto.createHash("sha256").update(`${appid}:${openid}`).digest("hex");
  const kitchenId = crypto.randomBytes(16).toString("hex");
  let response;

  await db.runTransaction(async transaction => {
    const userRef = transaction.collection("users").doc(userId);
    const { data: user } = await userRef.get();

    if (user && (user.openid !== openid || user.appid !== appid)) {
      throw new KitchenError("INVALID_USER", "用户身份记录异常，请重新登录");
    }

    // 同一用户的并发创建会在用户文档上产生写冲突，事务重试后走此分支。
    // 网络超时后的再次提交也只返回原厨房，不覆盖名称、成员或其他数据。
    if (user && user.kitchenId !== null) {
      if (typeof user.kitchenId !== "string" || !user.kitchenId.trim()) {
        throw new KitchenError("INVALID_BINDING", "厨房绑定信息异常，请重新登录核对");
      }
      const { data: kitchen } = await transaction.collection("kitchens").doc(user.kitchenId).get();
      if (!kitchen || !Array.isArray(kitchen.memberIds) || !kitchen.memberIds.includes(userId)) {
        throw new KitchenError("INVALID_BINDING", "厨房不存在或成员关系已失效，请重新登录核对");
      }
      response = publicResult(user, kitchen, false);
      return;
    }

    const kitchenRef = transaction.collection("kitchens").doc(kitchenId);
    const { data: collision } = await kitchenRef.get();
    if (collision) throw new Error("厨房编号冲突，请重试");

    const kitchen = {
      name,
      memberIds: [userId],
      createdAt: db.serverDate(),
      updatedAt: db.serverDate()
    };
    await kitchenRef.set({ data: kitchen });

    let nextUser;
    if (user) {
      await userRef.update({ data: { kitchenId, updatedAt: db.serverDate() } });
      nextUser = { ...user, kitchenId };
    } else {
      const newUser = {
        appid,
        openid,
        nickname: "微信用户",
        kitchenId,
        createdAt: db.serverDate(),
        updatedAt: db.serverDate()
      };
      await userRef.set({ data: newUser });
      nextUser = { ...newUser, _id: userId };
    }
    // 只有 runTransaction 成功提交后，此结果才返回客户端。
    response = publicResult(nextUser, { ...kitchen, _id: kitchenId }, true);
  });

  return response;
}

async function leaveKitchen(event, appid, openid) {
  // 绑定目标厨房，避免延迟到达的重试误退出后来新建/加入的厨房。
  if (typeof event.kitchenId !== "string" || !event.kitchenId.trim()) {
    throw new KitchenError("INVALID_KITCHEN", "缺少要退出的厨房，请重新登录查询");
  }
  const userId = crypto.createHash("sha256").update(`${appid}:${openid}`).digest("hex");
  let response;
  await db.runTransaction(async transaction => {
    const userRef = transaction.collection("users").doc(userId);
    const { data: user } = await userRef.get();
    if (!user || user.openid !== openid || user.appid !== appid) {
      throw new KitchenError("INVALID_USER", "用户身份记录异常，请重新登录");
    }
    if (user.kitchenId !== null) {
      if (user.kitchenId !== event.kitchenId) {
        throw new KitchenError("BINDING_CHANGED", "厨房关系已经变化，请退出登录后重新查询");
      }
      const kitchenRef = transaction.collection("kitchens").doc(user.kitchenId);
      const { data: kitchen } = await kitchenRef.get();
      if (!kitchen || !Array.isArray(kitchen.memberIds) || !kitchen.memberIds.includes(userId)) {
        throw new KitchenError("INVALID_BINDING", "厨房成员关系异常，请重新登录核对");
      }
      const memberIds = [...new Set(kitchen.memberIds)].filter(id => id !== userId);
      if (memberIds.length === 0) {
        // 最后一人退出：删除当前厨房记录，与用户解绑一起提交。
        await kitchenRef.remove();
      } else {
        // 所有成员地位相同：仍有成员时只更新成员列表，保留厨房业务数据。
        await kitchenRef.update({ data: {
          memberIds,
          updatedAt: db.serverDate()
        } });
      }
      await userRef.update({ data: { kitchenId: null, updatedAt: db.serverDate() } });
    }
    // 已经未绑定也返回成功，支持提交成功但响应丢失后的安全重试。
    response = {
      ok: true,
      user: { id: user._id, openid: user.openid, nickname: user.nickname || "微信用户", kitchenId: null },
      kitchen: null,
      kitchenStatus: "UNBOUND",
      message: "已退出厨房，请重新选择创建或加入厨房"
    };
  });
  return response;
}

const validInvite = token => typeof token === "string" && /^[a-f0-9]{32}$/.test(token);

function inviteCodeError(error) {
  const detail = String(error.errMsg || error.errmsg || error.message || "");
  const code = error.errcode || error.errCode || error.code || "";
  const reason = [code, detail].join(" ");
  console.warn("微信生成厨房小程序码失败", code, detail.replace(/[a-f0-9]{32}/gi, "***"));
  if (/\b85412\b|personal entity not verified/i.test(reason)) {
    return new KitchenError("85412", "小程序个人主体尚未通过微信验证，暂时无法生成小程序码");
  }
  if (/\b41030\b/.test(reason)) return new KitchenError("41030", "微信未找到扫码入口页，请核对对应版本的登录页");
  if (/\b48001\b|-604101|permission denied/i.test(reason)) {
    return new KitchenError(String(code || "PERMISSION"), "请检查 kitchens 的小程序码云调用权限");
  }
  return new KitchenError(String(code || "INVITE_CODE_FAILED"), "微信暂未生成小程序码");
}

async function generateInviteCode(details, envVersion) {
  let result;
  try {
    result = await cloud.openapi.wxacode.getUnlimited({ scene: details.inviteToken,
      page: "pages/login/login", width: 360, envVersion, checkPath: envVersion === "release" });
  } catch (error) {
    throw inviteCodeError(error);
  }
  if (result && (result.errcode || result.errCode)) throw inviteCodeError(result);
  const raw = result && result.buffer;
  let bytes;
  if (ArrayBuffer.isView(raw)) bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  else if (raw instanceof ArrayBuffer) bytes = Buffer.from(raw);
  else throw new KitchenError("INVALID_CODE_IMAGE", "微信未返回小程序码图片");
  const header = bytes.subarray(0, 8).toString("hex");
  let mime;
  if (header === "89504e470d0a1a0a") mime = "image/png";
  else if (header.startsWith("ffd8ff")) mime = "image/jpeg";
  else {
    // 微信也可能把 JSON 错误以二进制返回。
    let error;
    try { error = JSON.parse(bytes.toString("utf8")); } catch (_) {}
    if (error && error.errcode) throw inviteCodeError(error);
    throw new KitchenError("INVALID_CODE_IMAGE", "微信返回的小程序码图片格式异常");
  }
  return { ok: true, token: details.inviteToken, expires: details.inviteExpires,
    image: "data:" + mime + ";base64," + bytes.toString("base64") };
}

async function kitchenDetails(event, appid, openid) {
  const id = crypto.createHash("sha256").update(`${appid}:${openid}`).digest("hex");
  let details;
  await db.runTransaction(async tx => {
    const { data: user } = await tx.collection("users").doc(id).get();
    if (!user || !user.kitchenId || user.kitchenId !== event.kitchenId ||
        user.appid !== appid || user.openid !== openid) throw new KitchenError("NOT_MEMBER", "请重新确认厨房关系");
    const ref = tx.collection("kitchens").doc(user.kitchenId);
    const { data: kitchen } = await ref.get();
    if (!kitchen || !kitchen.memberIds.includes(id)) throw new KitchenError("NOT_MEMBER", "你已不在这个厨房");
    let { inviteToken, inviteExpires } = kitchen;
    if (!validInvite(inviteToken) || !(inviteExpires > Date.now())) {
      inviteToken = crypto.randomBytes(16).toString("hex");
      inviteExpires = Date.now() + 7 * 86400000;
      await ref.update({ data: { inviteToken, inviteExpires } });
    }
    details = { id: kitchen._id, name: kitchen.name, ids: [...new Set(kitchen.memberIds)], inviteToken, inviteExpires };
  });
  if (event.action === "inviteCode") {
    const envVersion = ["develop", "trial"].includes(event.envVersion) ? event.envVersion : "release";
    return generateInviteCode(details, envVersion);
  }
  const names = new Map();
  for (let i = 0; i < details.ids.length; i += 20) {
    const { data } = await db.collection("users").where({
      _id: db.command.in(details.ids.slice(i, i + 20)), kitchenId: details.id
    }).field({ nickname: true }).get();
    data.forEach(member => names.set(member._id, member.nickname));
  }
  const members = details.ids.map(member => ({ nickname: names.get(member) || "微信用户", self: member === id }));
  return { ok: true, kitchen: { id: details.id, name: details.name, members },
    token: details.inviteToken, expires: details.inviteExpires };
}

async function acceptInvite(event, appid, openid) {
  const invalid = () => new KitchenError("INVALID_INVITE", "邀请无效或已过期，请向成员索取新邀请");
  if (!validInvite(event.token)) throw invalid();
  const { data } = await db.collection("kitchens").where({ inviteToken: event.token }).field({ name: true, inviteExpires: true }).limit(1).get();
  if (!data.length || !(data[0].inviteExpires > Date.now())) throw invalid();
  if (event.action === "previewInvite") return { ok: true, name: data[0].name };
  const id = crypto.createHash("sha256").update(`${appid}:${openid}`).digest("hex");
  let response;
  await db.runTransaction(async tx => {
    const ref = tx.collection("kitchens").doc(data[0]._id);
    const { data: kitchen } = await ref.get();
    if (!kitchen || kitchen.inviteToken !== event.token || !(kitchen.inviteExpires > Date.now())) throw invalid();
    const userRef = tx.collection("users").doc(id);
    let { data: user } = await userRef.get();
    if (user && (user.appid !== appid || user.openid !== openid ||
        (user.kitchenId !== null && user.kitchenId !== kitchen._id))) {
      throw new KitchenError("ALREADY_BOUND", "请先退出当前厨房，再接受邀请");
    }
    const binding = { kitchenId: kitchen._id, updatedAt: db.serverDate() };
    if (!user) {
      const record = { ...binding, appid, openid, nickname: "微信用户", createdAt: db.serverDate() };
      await userRef.set({ data: record });
      user = { ...record, _id: id };
    } else if (user.kitchenId !== kitchen._id) {
      await userRef.update({ data: binding });
    }
    if (!kitchen.memberIds.includes(id)) {
      kitchen.memberIds = [...kitchen.memberIds, id];
      await ref.update({ data: { memberIds: kitchen.memberIds, updatedAt: db.serverDate() } });
    }
    response = publicResult(user, kitchen, false);
  });
  return response;
}

exports.main = async (event = {}) => {
  try {
    const { APPID, OPENID } = cloud.getWXContext();
    if (!APPID || !OPENID) throw new KitchenError("NO_IDENTITY", "无法确认微信身份，请重新登录");
    if (["details", "inviteCode"].includes(event.action)) return await kitchenDetails(event, APPID, OPENID);
    if (["previewInvite", "join"].includes(event.action)) return await acceptInvite(event, APPID, OPENID);
    if (event && ["getData", "saveData"].includes(event.action)) {
      return await require("./sync.js").sync(cloud, db, event, APPID, OPENID);
    }
    if (event && event.action === "create") return await createKitchen(event, APPID, OPENID);
    if (event && event.action === "leave") return await leaveKitchen(event, APPID, OPENID);
    throw new KitchenError("INVALID_ACTION", "不支持的厨房操作");
  } catch (error) {
    if (error instanceof KitchenError) {
      return { ok: false, code: error.code, message: error.message };
    }
    // 网络、事务提交等异常继续抛出，客户端不能将其解释为“确定未创建”。
    throw error;
  }
};
