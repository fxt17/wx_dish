// 先把选择的临时文件保存到本机，断网或重启后仍可由同步队列上传。
function keepImage(tempFilePath) {
  return new Promise((resolve, reject) => wx.saveFile({ tempFilePath,
    success: result => resolve(result.savedFilePath), fail: reject
  }));
}
module.exports = { keepImage };
