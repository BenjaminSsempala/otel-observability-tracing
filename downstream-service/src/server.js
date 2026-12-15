const app = require('./app');
const { logger } = require('./logger');

const port = process.env.PORT || 4000;

app.listen(port, '0.0.0.0', () => {
  logger.info({ port }, 'downstream-service listening');
});
