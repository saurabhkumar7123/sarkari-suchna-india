const { Queue } = require("bullmq");
const { getIoredisOptions } = require("../config/redisConnection");

const queue = new Queue("jobs", {
  connection: getIoredisOptions()
});

module.exports = queue;
