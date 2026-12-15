const updates = require('../lib/serviceUpdates');
const { escapeHtml } = require('../config/utils');

module.exports = {
  name: 'update',
  description: 'Kiểm tra và cập nhật commit đã qua CI',
  async execute(ctx, config, deps = {}) {
    const [, ...args] = (ctx.message?.text || '').trim().split(/\s+/);
    const operations = deps.updates || updates;
    try {
      if (args.includes('-h') || args.includes('--help')) {
        await ctx.replyWithHTML('Hướng dẫn lệnh /update\n<code>/update [local|all|node]</code> để xem commit.\n<code>/update status [node|all]</code> để xem kết quả.');
        return;
      }
      if (args[0] === 'status') {
        const items = await operations.getUpdateStatus(args[1], config);
        await ctx.replyWithHTML(escapeHtml(items.map(item => [item.node, item.status, item.revision, item.message].filter(Boolean).join(' ')).join('\n')));
        return;
      }
      const [target = 'local', revision] = args;
      if (!revision) {
        const verified = await operations.verifiedRevision();
        await ctx.replyWithHTML('Commit đã qua CI <code>' + verified + '</code>\nXác nhận bằng <code>/update ' +
          escapeHtml(target) + ' ' + verified + '</code>.');
        return;
      }
      await ctx.replyWithHTML('Đang kiểm tra và cập nhật <code>' + escapeHtml(target) + '</code>.');
      const results = await operations.queueUpdate(target, revision, config);
      await ctx.replyWithHTML(escapeHtml(results.map(item => item.node + ' ' + item.status).join('\n')) +
        '\nDùng <code>/update status ' + escapeHtml(target) + '</code> để kiểm tra.');
    } catch (error) {
      await ctx.replyWithHTML('Cập nhật dừng: ' + escapeHtml(error.message));
    }
  },
};
