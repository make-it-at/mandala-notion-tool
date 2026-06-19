/**
 * 重複排除機能付き非同期タスクキュー
 * 盤面の並行更新によるNotion APIの競合を防ぐために使用します。
 */
export class TaskQueue {
  constructor() {
    this.queues = new Map(); // chartId -> { running: boolean, pending: Function|null }
  }

  /**
   * キューにタスクを追加する。すでにタスクが実行中の場合は待機タスクを上書き（重複排除）する。
   * @param {string} chartId - チャート(大目標)のページID
   * @param {Function} taskFn - 実行する非同期関数
   */
  enqueue(chartId, taskFn) {
    if (!this.queues.has(chartId)) {
      this.queues.set(chartId, { running: false, pending: null });
    }
    const q = this.queues.get(chartId);

    if (q.running) {
      console.log(`🔄 [Queue] Deduplicated: Overwriting pending task for chart ${chartId}`);
      q.pending = taskFn;
    } else {
      q.running = true;
      this.runTask(chartId, taskFn);
    }
  }

  async runTask(chartId, taskFn) {
    try {
      await taskFn();
    } catch (err) {
      console.error(`❌ [Queue] Task failed for chart ${chartId}:`, err.message);
    } finally {
      const q = this.queues.get(chartId);
      if (q) {
        if (q.pending) {
          const nextTask = q.pending;
          q.pending = null;
          // 次のタスクを実行
          setImmediate(() => this.runTask(chartId, nextTask));
        } else {
          q.running = false;
          this.queues.delete(chartId); // キューが空になったら削除
          console.log(`🧹 [Queue] Queue cleared for chart ${chartId}`);
        }
      }
    }
  }
}
