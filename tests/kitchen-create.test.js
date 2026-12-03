const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const crypto = require("node:crypto");
const source = fs.readFileSync("cloudfunctions/kitchens/index.js", "utf8");
const userId = crypto.createHash("sha256").update("test-app:test-openid").digest("hex");
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const emptyData = () => ({ dishes: [], ingredients: [], consumeList: [], shortageList: [], orderList: [], dishCategories: [], ingredientCategories: [], randomDishSettings: null });
const user = kitchenId => ({
  _id: userId, appid: "test-app", openid: "test-openid", kitchenId,
  nickname: "原有昵称", avatar: "existing-avatar", createdAt: "original-date"
});

// 内存事务替身：读集版本检查、冲突重试、暂存写入和失败回滚。
// 不连接实际云环境，不依赖 wx-server-sdk 的本地安装。
function setup(seed = {}, options = {}) {
  const documents = new Map(Object.entries(copy(seed)));
  const revisions = new Map();
  const metrics = { attempts: 0, commits: 0, writes: 0 };
  let sequence = 0;
  const db = {
    command: { in: values => values },
    collection(name) {
      return { where(query) {
        const rows = [...documents].filter(([key, doc]) => key.startsWith(name + "/") &&
          Object.entries(query).every(([k, v]) => Array.isArray(v) ? v.includes(doc[k]) : doc[k] === v)).map(([, doc]) => copy(doc));
        return { field() { return this; }, limit() { return this; }, async get() { return { data: rows }; } };
      } };
    },
    serverDate: () => "server-time",
    async runTransaction(callback) {
      for (let attempt = 0; attempt < 4; attempt++) {
        metrics.attempts++;
        const reads = new Map();
        const staged = new Map();
        const transaction = {
          collection(collection) {
            return { doc(id) {
              const key = `${collection}/${id}`;
              return {
                async get() {
                  if (options.failRead) throw new Error("database unavailable");
                  reads.set(key, revisions.get(key) || 0);
                  return { data: copy(documents.get(key) || null) };
                },
                async set({ data }) {
                  if (options.failUserWrite && collection === "users") throw new Error("user write failed");
                  staged.set(key, { ...copy(data), _id: id });
                },
                async update({ data }) {
                  if (options.failUserWrite && collection === "users") throw new Error("user write failed");
                  staged.set(key, { ...copy(documents.get(key)), ...copy(data) });
                },
                async remove() {
                  if (options.failRemove) throw new Error("remove failed");
                  staged.set(key, null);
                }
              };
            } };
          }
        };
        const result = await callback(transaction);
        if ([...reads].some(([key, version]) => (revisions.get(key) || 0) !== version)) continue;
        if (options.failCommit) throw new Error("commit unavailable");
        for (const [key, value] of staged) {
          if (value === null) documents.delete(key);
          else documents.set(key, value);
          revisions.set(key, (revisions.get(key) || 0) + 1);
          metrics.writes++;
        }
        metrics.commits++;
        return { result };
      }
      throw new Error("transaction conflict");
    }
  };
  const cloud = {
    openapi: { wxacode: { async getUnlimited(args) {
      options.generatedCode = args;
      if (options.codeError) throw options.codeError;
      return { buffer: options.codeBuffer || Buffer.from("89504e470d0a1a0a", "hex") };
    } } },
    init() {},
    database(config) {
      assert.equal(config.throwOnNotFound, false);
      return db;
    },
    getWXContext: () => options.noIdentity ? {} : { APPID: "test-app", OPENID: "test-openid" }
  };
  const context = vm.createContext({
    Buffer, ArrayBuffer, console,
    exports: {},
    require(name) {
      if (name === "./sync.js") return require("../cloudfunctions/kitchens/sync.js");
      if (name === "wx-server-sdk") return cloud;
      if (name === "crypto") return {
        createHash: crypto.createHash,
        randomBytes: () => Buffer.alloc(16, options.collision ? 1 : ++sequence)
      };
      throw new Error(`Unexpected module: ${name}`);
    }
  });
  vm.runInContext(source, context);
  return { main: context.exports.main, documents, metrics };
}

test("成员可查看详情并生成与邀请卡共用的小程序码", async () => {
  const options = {};
  const env = setup({}, options);
  const { kitchen } = await env.main({ action: "create", name: "周末厨房" });
  const details = await env.main({ action: "details", kitchenId: kitchen.id });
  assert.equal(details.kitchen.members[0].self, true);
  assert.equal(details.kitchen.members[0].openid, undefined);
  const code = await env.main({ action: "inviteCode", kitchenId: kitchen.id, envVersion: "trial" });
  assert.match(code.image, /^data:image\/png;base64,/);
  assert.equal(code.token, details.token);
  assert.equal(options.generatedCode.scene, details.token);
  assert.equal(options.generatedCode.page, "pages/login/login");
  assert.equal(options.generatedCode.checkPath, false);
  assert.equal(options.generatedCode.envVersion, "trial");
  options.codeBuffer = Uint8Array.from([255, 216, 255, 224, 0]).buffer;
  const release = await env.main({ action: "inviteCode", kitchenId: kitchen.id });
  assert.match(release.image, /^data:image\/jpeg;base64,/);
  assert.equal(options.generatedCode.checkPath, true);
  options.codeBuffer = Buffer.from('{"errcode":41030,"errmsg":"invalid page"}');
  assert.equal((await env.main({ action: "inviteCode", kitchenId: kitchen.id })).code, "41030");
  options.codeError = { errCode: -604101, errMsg: "permission denied" };
  assert.equal((await env.main({ action: "inviteCode", kitchenId: kitchen.id })).code, "-604101");
  options.codeError = { errCode: -1, errMsg: "errCode: 85412 | errMsg: personal entity not verified" };
  assert.equal((await env.main({ action: "inviteCode", kitchenId: kitchen.id })).code, "85412");
  assert.equal((await env.main({ action: "details", kitchenId: "other" })).code, "NOT_MEMBER");
});

test("预览不会建档，确认加入可重试，过期邀请与跨厨房绑定被拒绝", async () => {
  const token = "f".repeat(32);
  const kitchen = { _id: "k1", name: "家", memberIds: ["first"], dishes: [{ dishId: 9 }], inviteToken: token, inviteExpires: Date.now() + 60000 };
  const env = setup({ "kitchens/k1": kitchen });
  assert.equal((await env.main({ action: "previewInvite", token })).name, "家");
  assert.equal(env.metrics.writes, 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    const joined = await env.main({ action: "join", token });
    assert.equal(joined.kitchenData.dishes[0].dishId, 9);
    assert.equal(joined.kitchen.memberCount, 2);
  }
  assert.equal(env.documents.get("users/" + userId).kitchenId, "k1");
  env.documents.get("users/" + userId).kitchenId = "other";
  assert.equal((await env.main({ action: "join", token })).code, "ALREADY_BOUND");
  env.documents.get("kitchens/k1").inviteExpires = 0;
  assert.equal((await env.main({ action: "join", token })).code, "INVALID_INVITE");
});

test("新用户确认创建：用户和空厨房一起提交", async () => {
  const env = setup();
  const result = await env.main({ action: "create", name: "  家的厨房  " });
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(result.kitchen.name, "家的厨房");
  assert.equal(Object.hasOwn(result.kitchen, "isOwner"), false);
  assert.equal(Object.hasOwn(env.documents.get(`kitchens/${result.kitchen.id}`), "ownerId"), false);
  assert.equal(result.kitchen.memberCount, 1);
  assert.equal(result.user.id, userId);
  assert.equal(result.user.kitchenId, result.kitchen.id);
  assert.equal(env.metrics.commits, 1);
  assert.equal(env.documents.size, 2);
  assert.equal(env.documents.get(`users/${userId}`).kitchenId, result.kitchen.id);
  assert.deepEqual(env.documents.get(`kitchens/${result.kitchen.id}`).memberIds, [userId]);
  assert.ok([...env.documents.keys()].every(key => /^(users|kitchens)\//.test(key)));
  assert.equal(result.user.createdAt, undefined);
  assert.equal(result.kitchenData.kitchenId, result.kitchen.id);
  for (const key of ["dishes", "ingredients", "consumeList", "shortageList", "orderList"]) {
    assert.ok(Array.isArray(result.kitchenData[key]));
    assert.equal(result.kitchenData[key].length, 0);
  }
});

test("同步读取兼容空厨房，保存与删除至空会原子递增版本且保留成员元数据", async () => {
  const env = setup();
  const created = await env.main({ action: "create", name: "家" });
  const kitchenId = created.kitchen.id;
  const initial = await env.main({ action: "getData", kitchenId });
  assert.equal(initial.ok, true);
  assert.equal(initial.revision, 0);
  assert.equal(initial.data.dishes.length, 0);
  const data = { ...emptyData(), dishes: [{ dishId: 1, dishName: "菜", dishCount: 1 }], dishCategories: ["热菜"] };
  const saved = await env.main({ action: "saveData", kitchenId, revision: 0, data });
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 1);
  const record = env.documents.get(`kitchens/${kitchenId}`);
  assert.equal(record.name, "家");
  assert.deepEqual(record.memberIds, [userId]);
  assert.equal(record.dishes[0].dishCount, 1);
  const cleared = await env.main({ action: "saveData", kitchenId, revision: 1, data: emptyData() });
  assert.equal(cleared.revision, 2);
  assert.equal(env.documents.get(`kitchens/${kitchenId}`).dishes.length, 0);
});

test("保存接口拒绝旧版本，并发保存只有一个版本可提交", async () => {
  const env = setup();
  const created = await env.main({ action: "create", name: "家" });
  const kitchenId = created.kitchen.id;
  const results = await Promise.all([1, 2].map(id => env.main({
    action: "saveData", kitchenId, revision: 0,
    data: { ...emptyData(), dishes: [{ dishId: id }] }
  })));
  assert.equal(results.filter(result => result.ok).length, 1);
  const rejected = results.find(result => !result.ok);
  assert.equal(rejected.code, "CONFLICT");
  assert.equal(rejected.revision, 1);
  assert.equal(env.documents.get(`kitchens/${kitchenId}`).dataRevision, 1);
});

test("同步接口核对当前微信身份与厨房成员，客户端不能伪造 userId 访问其他厨房", async () => {
  for (const memberIds of [[], ["someone-else"]]) {
    const env = setup({ [`users/${userId}`]: user("k1"), "kitchens/k1": { _id: "k1", memberIds } });
    for (const action of ["getData", "saveData"]) {
      const result = await env.main({ action, kitchenId: "k1", userId: "someone-else", revision: 0, data: emptyData() });
      assert.equal(result.code, "NOT_MEMBER");
      assert.equal(result.data, undefined);
      assert.equal(env.metrics.writes, 0);
    }
  }
  const env = setup({ [`users/${userId}`]: user("k2"), "kitchens/k1": { _id: "k1", memberIds: [userId] } });
  assert.equal((await env.main({ action: "getData", kitchenId: "k1" })).code, "NOT_MEMBER");
});

test("同步接口只写允许字段，拒绝异常列表、重复编号和其他厨房图片", async () => {
  const env = setup();
  const { kitchen } = await env.main({ action: "create", name: "家" });
  for (const data of [
    {}, { ...emptyData(), dishes: null },
    { ...emptyData(), dishes: [{ dishId: 1 }, { dishId: 1 }] },
    { ...emptyData(), dishes: [{ dishId: 1, dishImage: "cloud://env.bucket/kitchens/another/photo.jpg" }] },
    { ...emptyData(), dishes: [{ dishId: 1, $set: { anything: 1 } }] }
  ]) {
    const result = await env.main({ action: "saveData", kitchenId: kitchen.id, revision: 0, data });
    assert.equal(result.code, "INVALID_DATA");
  }
  const result = await env.main({ action: "saveData", kitchenId: kitchen.id, revision: 0,
    data: { ...emptyData(), memberIds: ["fake"], name: "fake", ownerId: "fake" }
  });
  assert.equal(result.ok, true);
  const record = env.documents.get(`kitchens/${kitchen.id}`);
  assert.equal(record.name, "家");
  assert.deepEqual(record.memberIds, [userId]);
  assert.equal(record.ownerId, undefined);
});

test("同步事务提交失败不保存半份库存或订单", async () => {
  const env = setup({ [`users/${userId}`]: user("k1"), "kitchens/k1": { _id: "k1", memberIds: [userId], ingredients: [{ ingredientId: 1, ingredientCount: 10 }] } }, { failCommit: true });
  await assert.rejects(env.main({ action: "saveData", kitchenId: "k1", revision: 0, data: emptyData() }));
  assert.equal(env.documents.get("kitchens/k1").ingredients[0].ingredientCount, 10);
  assert.equal(env.documents.get("kitchens/k1").dataRevision, undefined);
});

test("已有未绑定用户保留昵称、头像和创建时间", async () => {
  const env = setup({ [`users/${userId}`]: user(null) });
  const result = await env.main({ action: "create", name: "厨房" });
  const saved = env.documents.get(`users/${userId}`);
  assert.equal(result.created, true);
  assert.equal(saved.nickname, "原有昵称");
  assert.equal(saved.avatar, "existing-avatar");
  assert.equal(saved.createdAt, "original-date");
});

test("名称与身份校验在事务之前，失败不会创建任何记录", async () => {
  for (const name of [undefined, 10, "", " ", "a".repeat(21), "厨房\n名称", "厨房\u0000"]) {
    const env = setup();
    const result = await env.main({ action: "create", name });
    assert.equal(result.ok, false);
    assert.equal(result.code, "INVALID_NAME");
    assert.equal(env.metrics.attempts, 0);
    assert.equal(env.documents.size, 0);
  }
  assert.equal((await setup({}, { noIdentity: true }).main({ action: "create", name: "家" })).code, "NO_IDENTITY");
  assert.equal((await setup().main({ action: "join", name: "家" })).code, "INVALID_INVITE");
});

test("20 个 Unicode 字符合法，客户端身份和成员字段被忽略", async () => {
  const env = setup();
  const result = await env.main({
    action: "create", name: "🍳".repeat(20), openid: "fake", userId: "fake",
    kitchenId: "fake", ownerId: "fake", memberIds: ["fake"]
  });
  assert.equal(result.ok, true);
  assert.equal(result.user.id, userId);
  assert.equal(result.user.openid, "test-openid");
  assert.equal(Object.hasOwn(env.documents.get(`kitchens/${result.kitchen.id}`), "ownerId"), false);
  assert.deepEqual(env.documents.get(`kitchens/${result.kitchen.id}`).memberIds, [userId]);
});

test("响应丢失后重试返回原厨房，不覆盖名称或业务数据", async () => {
  const env = setup();
  const original = await env.main({ action: "create", name: "原名称" });
  env.documents.get(`kitchens/${original.kitchen.id}`).customData = { preserved: true };
  const retried = await env.main({ action: "create", name: "不同名称" });
  assert.equal(retried.created, false);
  assert.equal(retried.kitchen.id, original.kitchen.id);
  assert.equal(retried.kitchen.name, "原名称");
  assert.equal(env.documents.size, 2);
  assert.equal(env.metrics.writes, 2);
  assert.equal(env.documents.get(`kitchens/${original.kitchen.id}`).customData.preserved, true);
  assert.equal(JSON.stringify(retried.kitchenData), JSON.stringify(original.kitchenData));
});

test("并发创建冲突重试后只产生一个厨房", async () => {
  const env = setup();
  const results = await Promise.all([
    env.main({ action: "create", name: "厨房甲" }),
    env.main({ action: "create", name: "厨房乙" })
  ]);
  assert.equal(results[0].kitchen.id, results[1].kitchen.id);
  assert.equal(results.filter(result => result.created).length, 1);
  assert.equal(env.documents.size, 2);
  assert.ok(env.metrics.attempts >= 3);
});

test("写用户失败、提交失败或读失败不留下半成品", async () => {
  for (const options of [{ failUserWrite: true }, { failCommit: true }, { failRead: true }]) {
    const env = setup({}, options);
    await assert.rejects(env.main({ action: "create", name: "厨房" }));
    assert.equal(env.documents.size, 0);
    assert.equal(env.metrics.writes, 0);
  }
});

test("无效绑定不能被创建操作覆盖", async () => {
  for (const kitchenId of [undefined, "", "missing", 123]) {
    const env = setup({ [`users/${userId}`]: user(kitchenId) });
    const before = JSON.stringify([...env.documents]);
    const result = await env.main({ action: "create", name: "厨房" });
    assert.equal(result.code, "INVALID_BINDING");
    assert.equal(JSON.stringify([...env.documents]), before);
    assert.equal(env.metrics.writes, 0);
  }
});

test("非成员或身份不匹配不能取得厨房或建立新绑定", async () => {
  const nonMember = setup({
    [`users/${userId}`]: user("k1"),
    "kitchens/k1": { _id: "k1", name: "私有厨房", ownerId: "other", memberIds: ["other"] }
  });
  assert.equal((await nonMember.main({ action: "create", name: "新厨房" })).code, "INVALID_BINDING");
  assert.equal(nonMember.metrics.writes, 0);
  const wrongUser = setup({ [`users/${userId}`]: { ...user(null), appid: "other-app" } });
  assert.equal((await wrongUser.main({ action: "create", name: "家" })).code, "INVALID_USER");
});

test("厨房 ID 意外冲突时不覆盖已有厨房", async () => {
  const id = Buffer.alloc(16, 1).toString("hex");
  const env = setup({ [`kitchens/${id}`]: { _id: id, name: "已有厨房" } }, { collision: true });
  await assert.rejects(env.main({ action: "create", name: "新厨房" }), /冲突/);
  assert.equal(env.documents.size, 1);
  assert.equal(env.documents.get(`kitchens/${id}`).name, "已有厨房");
});

function leaveSeed(memberIds = ["other", userId]) {
  return {
    [`users/${userId}`]: user("k1"),
    "kitchens/k1": { _id: "k1", name: "保留厨房", memberIds, customData: ["保留菜品"] },
    "users/other": { _id: "other", kitchenId: "k1" }
  };
}

test("成员退出原子解除绑定，保留其他成员及厨房数据", async () => {
  const env = setup(leaveSeed());
  const result = await env.main({ action: "leave", kitchenId: "k1", userId: "other", openid: "fake" });
  assert.equal(result.ok, true);
  assert.equal(result.kitchenStatus, "UNBOUND");
  assert.equal(result.user.id, userId);
  assert.equal(result.user.kitchenId, null);
  assert.equal(result.kitchen, null);
  assert.equal(env.documents.get(`users/${userId}`).kitchenId, null);
  assert.equal(env.documents.get(`users/${userId}`).nickname, "原有昵称");
  assert.equal(env.documents.get("users/other").kitchenId, "k1");
  assert.deepEqual(env.documents.get("kitchens/k1").memberIds, ["other"]);
  assert.deepEqual(env.documents.get("kitchens/k1").customData, ["保留菜品"]);
});

test("唯一成员退出删除厨房、保留用户；之后可创建新厨房", async () => {
  const env = setup(leaveSeed([userId]));
  await env.main({ action: "leave", kitchenId: "k1" });
  assert.equal(env.documents.has("kitchens/k1"), false);
  assert.equal(env.documents.get(`users/${userId}`).kitchenId, null);
  assert.equal(env.documents.get(`users/${userId}`).nickname, "原有昵称");
  const created = await env.main({ action: "create", name: "新家" });
  assert.equal(created.created, true);
  assert.notEqual(created.kitchen.id, "k1");
  assert.equal(env.documents.has("kitchens/k1"), false);
});

test("首位成员退出与其他成员相同，不指定新负责人", async () => {
  const env = setup(leaveSeed([userId, "other", "third"]));
  const result = await env.main({ action: "leave", kitchenId: "k1" });
  assert.equal(result.ok, true);
  assert.equal(env.documents.get(`users/${userId}`).kitchenId, null);
  assert.equal(Object.hasOwn(env.documents.get("kitchens/k1"), "ownerId"), false);
  assert.deepEqual(env.documents.get("kitchens/k1").memberIds, ["other", "third"]);
  assert.deepEqual(env.documents.get("kitchens/k1").customData, ["保留菜品"]);
  assert.equal(env.documents.get("users/other").kitchenId, "k1");
});

test("旧厨房的 ownerId 不参与退出判断，也不进行交接", async () => {
  for (const ownerId of [userId, "other"]) {
    const seed = leaveSeed();
    seed["kitchens/k1"].ownerId = ownerId;
    const env = setup(seed);
    const restored = await env.main({ action: "create", name: "不会覆盖旧名称" });
    assert.equal(restored.created, false);
    assert.equal(Object.hasOwn(restored.kitchen, "isOwner"), false);
    const result = await env.main({ action: "leave", kitchenId: "k1" });
    assert.equal(result.ok, true);
    assert.equal(env.documents.get(`users/${userId}`).kitchenId, null);
    assert.deepEqual(env.documents.get("kitchens/k1").memberIds, ["other"]);
    assert.equal(env.documents.get("kitchens/k1").ownerId, ownerId);
    assert.deepEqual(env.documents.get("kitchens/k1").customData, ["保留菜品"]);
  }
});

test("单人厨房并发退出和删除后重试均安全，不影响其他厨房", async () => {
  const seed = leaveSeed([userId, userId]);
  seed["kitchens/unrelated"] = { _id: "unrelated", name: "其他厨房", memberIds: ["someone"] };
  const env = setup(seed);
  const results = await Promise.all([
    env.main({ action: "leave", kitchenId: "k1" }),
    env.main({ action: "leave", kitchenId: "k1" })
  ]);
  assert.ok(results.every(result => result.ok));
  assert.equal((await env.main({ action: "leave", kitchenId: "k1" })).ok, true);
  assert.equal(env.metrics.writes, 2);
  assert.equal(env.documents.has("kitchens/k1"), false);
  assert.deepEqual(env.documents.get("kitchens/unrelated"), seed["kitchens/unrelated"]);
});

test("单人厨房删除失败或后续解绑/提交失败，厨房与绑定均保留", async () => {
  for (const options of [{ failRemove: true }, { failUserWrite: true }, { failCommit: true }]) {
    const env = setup(leaveSeed([userId]), options);
    const before = JSON.stringify([...env.documents]);
    await assert.rejects(env.main({ action: "leave", kitchenId: "k1" }));
    assert.equal(JSON.stringify([...env.documents]), before);
    assert.equal(env.metrics.writes, 0);
  }
});

test("重复或并发退出不会重复写入；旧请求不退出新厨房", async () => {
  const env = setup(leaveSeed());
  const results = await Promise.all([
    env.main({ action: "leave", kitchenId: "k1" }),
    env.main({ action: "leave", kitchenId: "k1" })
  ]);
  assert.ok(results.every(result => result.ok));
  assert.equal(env.metrics.writes, 2);
  await env.main({ action: "create", name: "新家" });
  const before = JSON.stringify([...env.documents]);
  const result = await env.main({ action: "leave", kitchenId: "k1" });
  assert.equal(result.code, "BINDING_CHANGED");
  assert.equal(JSON.stringify([...env.documents]), before);
});

test("退出的身份、目标和成员校验失败不修改记录", async () => {
  const cases = [
    [leaveSeed(), {}, "INVALID_KITCHEN"],
    [{}, { kitchenId: "k1" }, "INVALID_USER"],
    [{ ...leaveSeed(), [`users/${userId}`]: { ...user("k1"), openid: "fake" } }, { kitchenId: "k1" }, "INVALID_USER"],
    [leaveSeed(), { kitchenId: "other" }, "BINDING_CHANGED"],
    [leaveSeed(["other"]), { kitchenId: "k1" }, "INVALID_BINDING"],
    [{ [`users/${userId}`]: user("k1") }, { kitchenId: "k1" }, "INVALID_BINDING"]
  ];
  for (const [seed, params, code] of cases) {
    const env = setup(seed);
    assert.equal((await env.main({ action: "leave", ...params })).code, code);
    assert.equal(env.metrics.writes, 0);
  }
});

test("退出事务失败完整回滚", async () => {
  for (const options of [{ failRead: true }, { failUserWrite: true }, { failCommit: true }]) {
    const env = setup(leaveSeed(), options);
    const before = JSON.stringify([...env.documents]);
    await assert.rejects(env.main({ action: "leave", kitchenId: "k1" }));
    assert.equal(JSON.stringify([...env.documents]), before);
    assert.equal(env.metrics.writes, 0);
  }
});
