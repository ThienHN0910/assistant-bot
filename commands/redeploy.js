const deployer = require('../lib/deployer');

module.exports = {
  name: 'redeploy',
  description: 'Thay bản web tĩnh hoặc quay về bản trước',
  async execute(ctx, config) {
    const [, name, source, confirmation] = (ctx.message?.text || '').trim().split(/\s+/);
    if (!name || !source) {
      await ctx.reply('Dùng /redeploy <dự án> <file.zip|rollback> với ZIP đã tải lên.');
      return;
    }
    if (confirmation !== 'confirm') {
      await ctx.reply(`Xác nhận bằng /redeploy ${name} ${source} confirm`);
      return;
    }
    try {
      await deployer.changeRelease(name, source === 'rollback' ? null : source, config);
      await ctx.reply(`Đã chuyển bản phát hành cho ${name}.`);
    } catch (error) {
      await ctx.reply(`Không thể chuyển bản phát hành: ${String(error.message).slice(0, 300)}`);
    }
  },
};
