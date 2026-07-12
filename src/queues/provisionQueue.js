// Serial queue with concurrency limit to prevent race conditions & API abuse.
class Queue {
  constructor(concurrency = 2) {
    this.concurrency = concurrency;
    this.running = 0;
    this.pending = [];
  }
  push(taskFn) {
    return new Promise((resolve, reject) => {
      this.pending.push({ taskFn, resolve, reject });
      try { require('../services/catalogService').scheduleUpdate(); } catch (_) {}
      this._drain();
    });
  }
  async _drain() {
    while (this.running < this.concurrency && this.pending.length) {
      const { taskFn, resolve, reject } = this.pending.shift();
      this.running++;
      Promise.resolve()
        .then(taskFn)
        .then(resolve, reject)
        .finally(() => {
          this.running--;
          try { require('../services/catalogService').scheduleUpdate(); } catch (_) {}
          this._drain();
        });
    }
  }
  stats() { return { running: this.running, pending: this.pending.length, concurrency: this.concurrency }; }
}

const provisionQueue = new Queue(2);
module.exports = { provisionQueue, Queue };
