// 云函数入口文件
const cloud = require('wx-server-sdk')// 引入微信官方的服务端 SDK
const crypto = require("crypto");// Node.js 中加载内置密码学模块

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV }) // 使用当前云环境

const db = cloud.database();// 获取当前云环境中的云数据库实例

// 查询指定记录。
// 记录不存在时返回 null；网络、权限等异常继续抛出。
// .collection 选择要操作的数据库集合
// .where 找 _id 等于变量 id 的记录
// .limit 最多只返回 1 条记录
// .get 执行这个查询, 得到结果
async function findById(collectionName, id) {
  const res = await db.collection(collectionName).where({ _id: id }).limit(1).get();
  return res.data[0] || null;
}

// 只查询用户。成功创建或加入厨房时，再建立用户记录。
async function findUser(appid, openid) {
  // 根据 appid 和 openid 生成一个固定的 SHA-256 用户 ID, 输出为十六进制字符串
  const userId = crypto.createHash("sha256").update(`${appid}:${openid}`).digest("hex");
  const user = await findById("users", userId);

  if (user && (user.openid !== openid || user.appid !== appid))
    throw new Error("用户身份记录异常");

  return user;
}

// 读取 kitchens 文档中的同名业务列表字段。
// 早期创建的厨房只有名称、成员等信息，缺少列表字段表示尚未添加数据。
// 已存在但类型错误的字段不能被静默替换为空数组。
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

exports.main = async () => {
  const { OPENID, APPID } = cloud.getWXContext();// 调用官方方法，获取本次调用的微信身份信息
  if (!OPENID || !APPID)
    throw new Error("无法获取微信身份");

  const record = await findUser(APPID, OPENID);

  if (!record) {
    return {
      isNewUser: true,
      user: null,
      kitchen: null,
      kitchenStatus: "UNBOUND",
      message: "请选择创建厨房或加入厨房"
    };
  }

  // 仅返回客户端需要的用户字段。
  const user = {
    id: record._id,
    openid: record.openid,
    nickname: record.nickname || "微信用户",
    kitchenId: record.kitchenId
  };

  // 明确未绑定厨房。
  if (record.kitchenId === null) {
    return {
      user,
      kitchen: null,
      kitchenStatus: "UNBOUND",
      message: "尚未加入厨房，请创建或加入一个厨房"
    };
  }

  // 字段异常不能当作正常的“未绑定”。
  if (typeof record.kitchenId !== "string" || !record.kitchenId.trim()) {
    return {
      user,
      kitchen: null,
      kitchenStatus: "INVALID",
      message: "厨房绑定信息异常，请重试或联系管理员"
    };
  }

  const kitchen = await findById("kitchens", record.kitchenId);

  if (!kitchen) {
    return {
      user,
      kitchen: null,
      kitchenStatus: "INVALID",
      message: "绑定的厨房不存在，请确认厨房状态"
    };
  }

  // 必须确实是厨房成员，不能只检查 kitchenId。
  if (!Array.isArray(kitchen.memberIds) || !kitchen.memberIds.includes(record._id)) {
    return {
      user,
      kitchen: null,
      kitchenStatus: "INVALID",
      message: "当前账号不在该厨房的成员列表中"
    };
  }

  return {
    user,
    kitchen: {
      id: kitchen._id,
      name: kitchen.name || "未命名厨房",
      memberCount: new Set(kitchen.memberIds).size
    },
    kitchenStatus: "BOUND",
    kitchenData: readKitchenData(kitchen),
    message: "厨房已就绪"
  };
};
