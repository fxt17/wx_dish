// 同步协议只包含业务数据；界面派生字段、临时图片链接不参与保存或冲突比较。
const LISTS = ["dishes", "ingredients", "consumeList", "shortageList", "orderList", "dishCategories", "ingredientCategories"];
const DERIVED = new Set(["starRating", "isInSeason", "ingredientExpireStatus", "ingredientExpireText", "dishImageUrl", "ingredientImageUrl"]);
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
function clean(value) {
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object") {
    const result = {};
    Object.keys(value).sort().forEach(key => {
      if (!DERIVED.has(key) && !["__proto__", "constructor", "prototype"].includes(key) && value[key] !== undefined) result[key] = clean(value[key]);
    });
    return result;
  }
  return value;
}
function normalize(value = {}) {
  const result = {};
  LISTS.forEach(key => { result[key] = clean(Array.isArray(value[key]) ? value[key] : []); });
  result.randomDishSettings = value.randomDishSettings ? clean(value.randomDishSettings)
    : { version: 1, configured: false, seasonalOnly: false, rules: [] };
  return result;
}
const equal = (a, b) => JSON.stringify(clean(a)) === JSON.stringify(clean(b));

// 三方合并：未修改的字段跟随云端；不同菜品/食材、不同字段可自动合并。
// 订单与库存相关联，作为整体合并，避免把两次扣库存或提交订单拼成半份操作。
function merge(base, local, remote) {
  const conflicts = [];
  function value(b, l, r, path) {
    if (equal(l, b)) return clone(r);
    if (equal(r, b) || equal(l, r)) return clone(l);
    if ([b, l, r].every(x => x && typeof x === "object" && !Array.isArray(x))) {
      const out = {};
      new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)]).forEach(key => {
        const next = value(b[key], l[key], r[key], `${path}.${key}`);
        if (next !== undefined) out[key] = next;
      });
      return out;
    }
    conflicts.push(path);
    return clone(l);
  }
  function records(b, l, r, id, path) {
    if (equal(l, b)) return clone(r);
    if (equal(r, b) || equal(l, r)) return clone(l);
    const map = rows => new Map(rows.map(row => [String(row[id]), row]));
    const bm = map(b), lm = map(l), rm = map(r);
    const out = [];
    new Set([...rm.keys(), ...lm.keys()]).forEach(key => {
      const next = value(bm.get(key), lm.get(key), rm.get(key), `${path}.${key}`);
      if (next !== undefined) out.push(next);
    });
    return out;
  }
  const result = {};
  result.dishes = records(base.dishes, local.dishes, remote.dishes, "dishId", "菜品");
  // 库存与菜单整体比较，不对关联清单进行独立字段合并。
  const orderKeys = ["ingredients", "orderList", "consumeList", "shortageList"];
  const group = data => orderKeys.map(key => data[key]);
  const chosen = value(group(base), group(local), group(remote), "库存与订单");
  orderKeys.forEach((key, index) => { result[key] = chosen[index]; });
  for (const key of ["dishCategories", "ingredientCategories", "randomDishSettings"]) {
    result[key] = value(base[key], local[key], remote[key], key);
  }
  return { data: normalize(result), conflicts };
}

function visitImages(data, fn) {
  const rows = [...data.dishes, ...data.ingredients, ...data.orderList.map(row => row.dish).filter(Boolean)];
  rows.forEach(row => {
    for (const key of ["dishImage", "ingredientImage"]) if (typeof row[key] === "string" && row[key]) fn(row, key);
  });
}
module.exports = { LISTS, clone, clean, normalize, equal, merge, visitImages };
