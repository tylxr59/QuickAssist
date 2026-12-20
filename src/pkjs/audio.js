'use strict';
// 30 seconds of 16 kHz, 16-bit mono audio. Only fills while Home Assistant is still connecting.
var MAX_BUFFERED_BYTES = 960000;
// Holds live microphone audio until Home Assistant is ready for it, then passes it straight through.
// A null chunk marks the end of speech.
function Feed() {
  this.queue = [];
  this.size = 0;
  this.sink = null;
  this.ended = false;
  this.overflow = false;
  this.claimed = false; // A recording belongs to one command and is never sent twice.
  this.stopped = false; // The microphone is off and every chunk has arrived.
}
Feed.prototype.write = function(chunk) {
  if (this.ended || this.overflow || !chunk || !chunk.byteLength) return;
  if (this.sink) { this.sink(chunk); return; }
  if (this.size + chunk.byteLength > MAX_BUFFERED_BYTES) {
    // Dropping part of a command could change its meaning, so the whole recording is unusable.
    this.overflow = true; this.queue = []; this.size = 0;
    return;
  }
  this.queue.push(chunk); this.size += chunk.byteLength;
};
Feed.prototype.end = function() {
  if (this.ended) return;
  this.ended = true;
  if (this.sink) this.sink(null); else this.queue.push(null);
};
Feed.prototype.attach = function(sink) {
  var queued = this.queue;
  this.queue = []; this.size = 0; this.sink = sink;
  for (var i = 0; i < queued.length; i++) sink(queued[i]);
};
module.exports = {Feed: Feed, MAX_BUFFERED_BYTES: MAX_BUFFERED_BYTES};
