// app.js
App({
  _routingEntry: false,
  _entryNavigation: null,
  _loginAttempt: null,
  onLaunch: function () {
    this.globalData = {
      loginStatus: "loggedOut",

      user: null,// 仅在云函数确认身份后赋值；本次运行内共享，不将本地缓存当作登录凭证。
      pendingKitchenChoice: null,// 仅用于身份确认后的厨房选择流程，不是云端权限凭证。
      kitchen: null,
      kitchenStatus: "UNKNOWN",
      kitchenMessage: "",
      kitchenDataReady: false,// 仅记录是否接收过云端数据，不限制页面或功能；空数组正常使用。
      syncStatus: "idle",
      syncMessage: "尚未同步",
      randomDishSettings: null,
      // env 参数说明：
      // env 参数决定接下来小程序发起的云开发调用（wx.cloud.xxx）会请求到哪个云环境的资源
      // 此处请填入环境 ID, 环境 ID 可在微信开发者工具右上顶部工具栏点击云开发按钮打开获取
      env: "cloud1-d1g20bvre49cb67cb",
      // 菜品
      dishes:[],
      // 冰箱食材
      ingredients:[],
      // 待消耗食材清单(点菜后食材充足生成,用于在冰箱页面手动点击确认消耗食材)
      consumeList:[],
      // 待购买食材清单(点菜后食材缺少生成,用于参照购买食材,新食材入库后消失,刷新consumeList)
      shortageList:[],
      // 当前选择的菜单(点菜后固定生成,用于确认制作菜品并扣除冰箱食材)
      orderList:[],
    };
    if (!wx.cloud) {
      console.error("请使用 2.2.3 或以上的基础库以使用云能力");
    } 
    else {
      wx.cloud.init({
        // env: this.globalData.env,
        env: this.globalData.env,
        traceUser: true,
      });
    }
    // 默认入口为独立登录页；不在启动阶段重复跳转。
  },

  // 清理内存中的当前用户和业务数据，不会删除云端数据，也不会删除本地存储
  clearSession() {
    this._diceSettingsEditor = null;
    if (this._kitchenSync) this._kitchenSync.stop();
    this._loginAttempt = null;
    Object.assign(this.globalData, {
      loginStatus: "loggedOut",

      user: null,
      pendingKitchenChoice: null,
      kitchen: null,
      kitchenStatus: "UNKNOWN",
      kitchenMessage: "",
      kitchenDataReady: false,
      syncStatus: "idle",
      syncMessage: "尚未同步",
      randomDishSettings: null,
  
      dishes: [],
      ingredients: [],
      consumeList: [],
      shortageList: [],
      orderList: []
    });
  },

  getKitchenSync() {
    if (!this._kitchenSync) {
      this._kitchenSync = require("./utils/kitchenSync.js").createKitchenSync({
        app: this, wx,
        canSync: () => {
          if (this._diceSettingsEditor) return false;
          const pages = getCurrentPages();
          const page = pages[pages.length - 1];
          return !page || !["pages/editDish/editDish", "pages/editIngredient/editIngredient", "pages/categoriesManagement/categoriesManagement"].includes(page.route);
        },
        notify: () => {
          const pages = getCurrentPages();
          const page = pages[pages.length - 1];
          // 只刷新列表/个人中心；不覆盖正在编辑的表单或拖拽中的分类草稿。
          if (page && typeof page.onKitchenSync === "function") {
            try { page.onKitchenSync(); }
            catch (error) { console.error("刷新同步数据显示失败", error); }
          }
        }
      });
    }
    return this._kitchenSync;
  },
  startKitchenSync(initial) { this.getKitchenSync().start(initial); },
  markKitchenDirty() { if (this._kitchenSync) this._kitchenSync.mark(); },
  syncKitchenData() {
    if (!this.requireLogin()) return Promise.resolve(false);
    if (!this._kitchenSync) this.startKitchenSync();
    return this.getKitchenSync().run();
  },
  onShow() { if (this._kitchenSync) this._kitchenSync.show(); },
  onHide() { if (this._kitchenSync) this._kitchenSync.hide(); },

  // 由页面调用，统一决定登录、厨房选择和个人中心的入口。
  // 返回导航结果；失败不改变已确认的登录状态。
  routeByLoginStatus() {
    const { loginStatus, kitchenStatus, pendingKitchenChoice, user } = this.globalData;
    if (loginStatus === "checking") return Promise.resolve(false);
    let url;
    let useNavigateTo = false;
    if (loginStatus === "loggedOut") {
      url = "/pages/login/login";
    } else if (loginStatus === "loggedIn") {
      if (kitchenStatus === "UNBOUND" && pendingKitchenChoice) {
        url = "/pages/kitchenEntry/kitchenEntry";
        useNavigateTo = true;
      } else if ((kitchenStatus === "BOUND" || kitchenStatus === "INVALID") && user) {
        url = "/pages/mine/mine";
      } else {
        // 不把矛盾的本地状态当作有效会话。
        this.clearSession();
        url = "/pages/login/login";
      }
    } else {
      console.error("未知登录状态：", loginStatus);
      return Promise.resolve(false);
    }
    const pages = getCurrentPages();
    const currentPage = pages[pages.length - 1];
    if (currentPage && `/${currentPage.route}` === url) return Promise.resolve(true);
    if (this._routingEntry) {
      return this._entryNavigation && this._entryNavigation.url === url
        ? this._entryNavigation.promise : Promise.resolve(false);
    }

    const navigation = { url };
    let finish;
    navigation.promise = new Promise(resolve => { finish = resolve; });
    this._entryNavigation = navigation;
    this._routingEntry = true;
    const settle = success => {
      if (this._entryNavigation === navigation) {
        this._entryNavigation = null;
        this._routingEntry = false;
      }
      finish(success);
    };
    const options = {
      url,
      success: () => settle(true),
      fail: error => {
        console.error("入口跳转失败：", error);
        settle(false);
        wx.showToast({title: "页面打开失败，请重试",icon: "none"});
      }
    };
    try {
      if (useNavigateTo) wx.navigateTo(options);
      else wx.reLaunch(options);
    } catch (error) {
      options.fail(error);
    }
    return navigation.promise;
  },


  // 页面访问只检查登录和厨房关系，与厨房是否已有数据无关。
  requireLogin() {
    const {loginStatus, user, kitchen, kitchenStatus} = this.globalData;
    if (loginStatus === "loggedIn" && user && user.openid && kitchen &&
      kitchen.id === user.kitchenId && kitchenStatus === "BOUND")
      return true;
    this.routeByLoginStatus();
    return false;
  },

});
