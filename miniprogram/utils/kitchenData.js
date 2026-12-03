const categoryUtil = require("./category.js");
const LIST_KEYS = ["dishes", "ingredients", "consumeList", "shortageList", "orderList"];

function emptyKitchenData(kitchenId) {
  const data = { kitchenId };
  LIST_KEYS.forEach(key => { data[key] = []; });
  return data;
}

// 完整接收列表后即为就绪，列表长度为零也不影响搜索、新增等操作。
function applyKitchenData(state, kitchen, data, { newKitchen = false } = {}) {
  if (data === undefined) {
    // 兼容只返回厨房关系的云函数：当前列表仍可使用，分类缓存也必须按厨房隔离。
    categoryUtil.useKitchen(kitchen.id, { empty: newKitchen });
    return false;
  }
  if (!data || !kitchen || data.kitchenId !== kitchen.id ||
    !LIST_KEYS.every(key => Array.isArray(data[key]) && data[key].every(
      item => item && typeof item === "object" && !Array.isArray(item)))) {
    throw new Error("云端返回的厨房数据不完整或不匹配");
  }
  const lists = {};
  LIST_KEYS.forEach(key => { lists[key] = JSON.parse(JSON.stringify(data[key])); });
  // 分类缓存按厨房隔离；新建厨房不继承其他厨房或旧版本的分类。
  categoryUtil.useKitchen(kitchen.id, { empty: newKitchen });
  Object.assign(state, lists, { kitchenDataReady: true });
  return true;
}

module.exports = { emptyKitchenData, applyKitchenData };
