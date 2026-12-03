// 不连接云端：通过只读数据库替身验证登录云函数不会创建或修改记录。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const crypto = require("node:crypto");
const source = fs.readFileSync("cloudfunctions/login/index.js", "utf8");
const userId = crypto.createHash("sha256").update("test-app:test-openid").digest("hex");
const existingUser = kitchenId => ({
  _id: userId, openid: "test-openid", appid: "test-app", kitchenId, nickname: "原有昵称"
});

function setup(user = null, kitchen = null, options = {}) {
  const reads = [];
  let writes = 0;
  const rejectWrite = () => { writes++; throw new Error("不允许写入"); };
  const db = {
    collection(name) {
      return {
        add: rejectWrite,
        set: rejectWrite,
        update: rejectWrite,
        remove: rejectWrite,
        where(query) {
          return { limit() { return { async get() {
            reads.push({ name, id: query._id });
            if (options.queryError) throw new Error("数据库不可用");
            const record = name === "users" ? user : kitchen;
            return { data: record && record._id === query._id ? [record] : [] };
          } }; } };
        }
      };
    }
  };
  const cloud = {
    init() {},
    database: () => db,
    getWXContext: () => options.noIdentity ? {} : { APPID: "test-app", OPENID: "test-openid" }
  };
  const context = vm.createContext({
    exports: {},
    require(name) {
      if (name === "crypto") return crypto;
      if (name === "wx-server-sdk") return cloud;
      throw new Error(`Unexpected module: ${name}`);
    }
  });
  vm.runInContext(source, context);
  return { main: context.exports.main, reads, writes: () => writes };
}

test("新用户反复查询仍不创建记录", async () => {
  const env = setup();
  for (let i = 0; i < 2; i++) {
    const result = await env.main();
    assert.equal(result.isNewUser, true);
    assert.equal(result.user, null);
    assert.equal(result.kitchen, null);
    assert.equal(result.kitchenStatus, "UNBOUND");
  }
  assert.equal(env.writes(), 0);
  assert.ok(env.reads.every(read => read.name === "users"));
});

test("已有未绑定用户保持原记录不变", async () => {
  const user = existingUser(null);
  const before = JSON.stringify(user);
  const env = setup(user);
  const result = await env.main();
  assert.equal(result.user.id, userId);
  assert.equal(result.user.nickname, "原有昵称");
  assert.equal(result.kitchenStatus, "UNBOUND");
  assert.equal(JSON.stringify(user), before);
  assert.equal(env.writes(), 0);
});

test("有效厨房仅返回允许显示的成员摘要", async () => {
  const env = setup(existingUser("k1"), {
    _id: "k1", name: "家", memberIds: [userId, "other"], secret: "not-returned"
  });
  const result = await env.main();
  assert.equal(result.kitchenStatus, "BOUND");
  assert.equal(Object.hasOwn(result.kitchen, "isOwner"), false);
  assert.equal(result.kitchen.memberCount, 2);
  assert.equal(result.kitchen.secret, undefined);
  assert.equal(env.writes(), 0);
});

test("已有空厨房重新登录返回完整空列表，不因缺少早期业务字段而处于未加载状态", async () => {
  const kitchen = { _id: "k1", name: "空厨房", memberIds: [userId] };
  const env = setup(existingUser("k1"), kitchen);
  const before = JSON.stringify(kitchen);
  const result = await env.main();
  assert.equal(result.kitchenData.kitchenId, "k1");
  for (const key of ["dishes", "ingredients", "consumeList", "shortageList", "orderList"]) {
    assert.ok(Array.isArray(result.kitchenData[key]));
    assert.equal(result.kitchenData[key].length, 0);
  }
  assert.equal(JSON.stringify(kitchen), before);
  assert.equal(env.writes(), 0);
});

test("厨房已有列表原样返回，不将已有菜品、食材和订单替换为空", async () => {
  const kitchen = { _id: "k1", memberIds: [userId],
    dishes: [{ dishId: "dish", dishCount: 1 }],
    ingredients: [{ ingredientId: "ingredient", ingredientCount: 10 }],
    consumeList: [{ name: "木耳", count: 2 }],
    shortageList: [{ name: "肉", count: 3 }],
    orderList: [{ dish: { dishId: "dish" } }]
  };
  const result = await setup(existingUser("k1"), kitchen).main();
  for (const key of ["dishes", "ingredients", "consumeList", "shortageList", "orderList"]) {
    assert.deepEqual(result.kitchenData[key], kitchen[key]);
  }
});

test("厨房字段损坏或身份不匹配时，不返回伪装为空的数据", async () => {
  for (const value of [null, {}, "not-an-array"]) {
    await assert.rejects(setup(existingUser("k1"), {
      _id: "k1", memberIds: [userId], dishes: value
    }).main(), /厨房数据字段异常/);
  }
  const result = await setup(existingUser("k1"), {
    _id: "k1", memberIds: ["another-user"], dishes: [{ dishId: "private" }]
  }).main();
  assert.equal(result.kitchenData, undefined);
});

test("旧 ownerId 字段不影响查询，且不会返回负责人信息", async () => {
  for (const ownerId of [userId, "other"]) {
    const kitchen = { _id: "k1", name: "旧厨房", ownerId, memberIds: [userId, "other"] };
    const before = JSON.stringify(kitchen);
    const env = setup(existingUser("k1"), kitchen);
    const result = await env.main();
    assert.equal(result.kitchenStatus, "BOUND");
    assert.deepEqual(Object.keys(result.kitchen).sort(), ["id", "memberCount", "name"]);
    assert.equal(JSON.stringify(kitchen), before);
    assert.equal(env.writes(), 0);
  }
  // 即使旧字段指向当前用户，不在成员列表中仍不允许访问。
  const result = await setup(existingUser("k1"), {
    _id: "k1", ownerId: userId, memberIds: ["other"]
  }).main();
  assert.equal(result.kitchenStatus, "INVALID");
});

test("失效绑定和非成员不被当作新用户", async () => {
  for (const kitchen of [null, { _id: "k1", memberIds: ["other"] }]) {
    const env = setup(existingUser("k1"), kitchen);
    const result = await env.main();
    assert.equal(result.kitchenStatus, "INVALID");
    assert.equal(result.kitchen, null);
    assert.equal(env.writes(), 0);
  }
  for (const kitchenId of [undefined, "", 3]) {
    const result = await setup(existingUser(kitchenId)).main();
    assert.equal(result.kitchenStatus, "INVALID");
  }
});

test("数据库失败不能当作新用户", async () => {
  const env = setup(null, null, { queryError: true });
  await assert.rejects(env.main(), /数据库不可用/);
  assert.equal(env.writes(), 0);
});

test("缺少身份或用户身份不匹配拒绝查询结果", async () => {
  const missing = setup(null, null, { noIdentity: true });
  await assert.rejects(missing.main(), /无法获取微信身份/);
  assert.equal(missing.reads.length, 0);
  const mismatch = setup({ ...existingUser(null), openid: "someone-else" });
  await assert.rejects(mismatch.main(), /用户身份记录异常/);
  assert.equal(mismatch.writes(), 0);
});
