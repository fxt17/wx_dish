// pages/detailIngredient/detailIngredient.js
const app=getApp();
const ingredientUtil = require("../../utils/ingredient.js");
Page({

  /**
   * 页面的初始数据
   */
  data: {
    ingredient:[],
    ingredientId:null,
  },

  editIngredient(){
    if(!this.data.ingredient){return;}
    let ingredientId=this.data.ingredient.ingredientId;
    wx.navigateTo({url:"/pages/editIngredient/editIngredient?ingredientId="+ingredientId});
  },
  deleteIngredient(){
    wx.showModal({//提示窗
      title:"删除食材",
      content:"确定删除该食材吗？",
      success:(res)=>{
        if(res.confirm){
          let ingredientId=this.data.ingredient.ingredientId;
          let ingredients=app.globalData.ingredients;
          let index=ingredients.findIndex(item=>{return item.ingredientId==ingredientId;});
          if (index !== -1) {
            ingredients.splice(index, 1);// 删除食材
            ingredientUtil.syncOrderIngredients();// 同步到缺料清单
          }
          wx.showToast({title:"食材已删除",icon:"success"});
          setTimeout(()=>{wx.navigateBack();},1000);//返回
      }
     }
    })
  },
  /**
   * 生命周期函数--监听页面加载
   */
  onLoad(options) {
    if (!app.requireLogin()) return;
    let ingredientId=options.ingredientId;/*兼容旧数字编号和跨设备唯一编号*/
    this.setData({ingredientId:ingredientId});
    let ingredient=app.globalData.ingredients.find(item=>{return item.ingredientId==ingredientId;});
    this.setData({ingredient:ingredient});
  },

  /**
   * 生命周期函数--监听页面初次渲染完成
   */
  onReady() {

  },

  /**
   * 生命周期函数--监听页面显示
   */
  onShow() {
    if (!app.requireLogin()) return;
    let ingredient=app.globalData.ingredients.find(item=>{
      return item.ingredientId==this.data.ingredientId;
    });
    if (!ingredient) {
      if (!this._returningToFridge) {
        this._returningToFridge = true;
        wx.showToast({title:"食材已不存在",icon:"none"});
        wx.redirectTo({url:"/pages/fridge/fridge"});
      }
      return;
    }
    this.setData({ingredient:ingredient});
  },

  /**
   * 生命周期函数--监听页面隐藏
   */
  onHide() {

  },
  onKitchenSync(){ this.onShow(); },

  /**
   * 生命周期函数--监听页面卸载
   */
  onUnload() {

  },

  /**
   * 页面相关事件处理函数--监听用户下拉动作
   */
  onPullDownRefresh() {

  },

  /**
   * 页面上拉触底事件的处理函数
   */
  onReachBottom() {

  },

  /**
   * 用户点击右上角分享
   */
  onShareAppMessage() {

  }
})
