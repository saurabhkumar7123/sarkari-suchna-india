const { Worker } = require("bullmq");
const { getIoredisOptions } = require("../config/redisConnection");

const connection = getIoredisOptions();

new Worker(
  "jobs",
  async (job) => {
    console.log("Processing job:", job.name);
  },
  { connection }
);
