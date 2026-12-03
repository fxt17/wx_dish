let imageNumber = 0;

function needsVerification(error) {
  if (!error) return false;
  return [error.code, error.errCode, error.errMsg, error.message]
    .some(value => /\b85412\b|personal entity not verified/i.test(String(value)));
}

Page({
  data: { kitchen: null, token: "", code: "", error: "", codeError: "", needsVerification: false, expiry: "" },
  async onShow() {
    this._request = {};
    this.clearCodeFile();
    const app = getApp();
    if (!app.requireLogin()) return;
    const kitchenId = app.globalData.kitchen.id;
    const request = this._request;
    this.setData({ kitchen: null, token: "", code: "", error: "", codeError: "" });
    try {
      const { result } = await wx.cloud.callFunction({ name: "kitchens", data: { action: "details", kitchenId } });
      if (this._request !== request) return;
      if (!result || !result.ok || result.kitchen.id !== kitchenId) throw new Error(result && result.message || "无法获取厨房详情");
      this.setData({ kitchen: result.kitchen, token: result.token, expiry: new Date(result.expires).toLocaleDateString() });
      app.globalData.kitchen.memberCount = result.kitchen.members.length;
      await this.loadCode();
    } catch (error) {
      if (this._request === request) this.setData({ error: error.message || "厨房详情加载失败" });
    }
  },
  async loadCode() {
    const request = this._request;
    if (!request || !this.data.kitchen || this._loadingCode === request) return;
    this._loadingCode = request;
    this.setData({ code: "", codeError: "", needsVerification: false });
    let stage = "调用云函数";
    try {
      const { envVersion } = wx.getAccountInfoSync().miniProgram;
      const { result } = await wx.cloud.callFunction({ name: "kitchens", data: {
        action: "inviteCode", kitchenId: this.data.kitchen.id, envVersion
      } });
      if (request !== this._request) return;
      if (!result || !result.ok) {
        if (needsVerification(result)) {
          this.setData({ needsVerification: true });
          return;
        }
        this.setData({ codeError: result && result.message
          ? result.message + (result.code ? "（" + result.code + "）" : "") : "厨房云函数未返回取码结果" });
        return;
      }
      stage = "读取图片数据";
      const parts = /^data:image\/(?:png|jpeg);base64,([\s\S]+)$/.exec(result.image || "");
      if (!parts || !/^[a-f0-9]{32}$/.test(result.token)) throw new Error("小程序码数据不完整");
      // 兼容旧云函数将 JPEG 也标为 PNG 的情况，按图片实际内容选扩展名。
      const payload = parts[1];
      const ext = payload.startsWith("/9j/") ? "jpg" : payload.startsWith("iVBORw0KGg") ? "png" : "";
      if (!ext) throw new Error("小程序码图片格式异常");
      if (result.token !== this.data.token && !(result.expires > Date.now())) {
        this.setData({ codeError: "邀请已更新，请重新进入厨房详情" });
        return;
      }
      stage = "保存小程序码图片";
      const path = wx.env.USER_DATA_PATH + "/kitchen-invite-" + (++imageNumber) + "." + ext;
      wx.getFileSystemManager().writeFileSync(path, payload, "base64");
      this._codeFile = path;
      this.setData({ code: path, token: result.token,
        expiry: result.expires ? new Date(result.expires).toLocaleDateString() : this.data.expiry });
    } catch (error) {
      if (request !== this._request) return;
      console.warn(stage + "失败", error.errMsg || error.message);
      if (needsVerification(error)) {
        this.setData({ needsVerification: true });
        return;
      }
      const code = error.errCode || (/errCode:\s*(-?\d+)/i.exec(error.errMsg || error.message) || [])[1];
      this.setData({ codeError: stage + "失败" + (code ? "（" + code + "）" : "") });
    } finally {
      if (this._loadingCode === request) this._loadingCode = null;
    }
  },
  clearCodeFile() {
    if (this._codeFile) {
      wx.getFileSystemManager().unlink({ filePath: this._codeFile, fail() {} });
      this._codeFile = "";
    }
  },
  onCodeImageError(event) {
    if (!this._codeFile || event.currentTarget.dataset.path !== this._codeFile) return;
    console.warn("显示小程序码失败", event.detail.errMsg);
    this.clearCodeFile();
    this.setData({ code: "", codeError: "微信未能显示小程序码图片" });
  },
  copyId() { wx.setClipboardData({ data: this.data.kitchen.id }); },
  copyInvite() { wx.setClipboardData({ data: this.data.token }); },
  onShareAppMessage() {
    if (!this.data.token) return { title: "我的厨房", path: "/pages/login/login" };
    return { title: "邀请你加入「" + this.data.kitchen.name + "」", path: "/pages/login/login?invite=" + this.data.token };
  },
  onUnload() { this._request = null; this.clearCodeFile(); }
});
