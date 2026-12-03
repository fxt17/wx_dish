const STORAGE_KEYS = {
  dish: "miniprogram_dish_categories",
  ingredient: "miniprogram_ingredient_categories"
};

let activeKitchenId = null;

function storageKey(type) {
  return activeKitchenId
    ? `${STORAGE_KEYS[type]}:kitchen:${activeKitchenId}`
    : STORAGE_KEYS[type];
}

const defaultDishCategories = [];

const defaultIngredientCategories = [];

//根据type加载本地缓存
function loadCategories(type, defaults) {
  try {
    const storedCategories = wx.getStorageSync(storageKey(type));
    return Array.isArray(storedCategories)? [...storedCategories]:[...defaults];
  } catch (error) {
    console.warn(`读取${type}分类失败，使用默认分类`, error);
    return [...defaults];
  }
}

const categoryData = {
  dishCategories: loadCategories("dish", defaultDishCategories),
  ingredientCategories: loadCategories("ingredient", defaultIngredientCategories),
  ingredientUnits: ["g", "kg", "mL", "L", "个", "瓶"],

  // 新厨房使用空分类；缓存按厨房隔离，不删除或覆盖原来的分类缓存。
  useKitchen(kitchenId, { empty = false } = {}) {
    if (typeof kitchenId !== "string" || !kitchenId.trim()) {
      throw new Error("缺少有效厨房 ID");
    }
    activeKitchenId = kitchenId;
    const dishes = empty ? [] : loadCategories("dish", []);
    const ingredients = empty ? [] : loadCategories("ingredient", []);
    this.dishCategories.splice(0, this.dishCategories.length, ...dishes);
    this.ingredientCategories.splice(0, this.ingredientCategories.length, ...ingredients);
  },

  // 原地更新导出的数组，保证已经加载本模块的页面也能读取到新分类；
  applySharedCategories(kitchenId, dishes, ingredients) {
    activeKitchenId = kitchenId;
    this.dishCategories.splice(0, this.dishCategories.length, ...dishes);
    this.ingredientCategories.splice(0, this.ingredientCategories.length, ...ingredients);
    try {
      wx.setStorageSync(storageKey("dish"), dishes);
      wx.setStorageSync(storageKey("ingredient"), ingredients);
    } catch (error) { console.warn("缓存共享分类失败", error); }
  },

  // 同时写入本地存储，使分类在小程序重新启动后仍然保留。
  saveCategories(type, categories) {
    const target = type==="dish"? this.dishCategories:type==="ingredient"? this.ingredientCategories:null;// 根据type匹配相应的分类数据（原本的分类数据）

    if (!target || !Array.isArray(categories)) {return false;}

    const nextCategories = [...categories];// 修改后的分类数据
    target.splice(0, target.length, ...nextCategories);// 删除原分类假如新分类
    getApp().markKitchenDirty();

    // 保存至本地缓存
    try {
      wx.setStorageSync(storageKey(type), nextCategories);//保存到当前厨房的本地缓存中
      return true;
    } catch (error) {
      console.error(`保存${type}分类失败`, error);
      return false;
    }
  }
};

module.exports = categoryData;
