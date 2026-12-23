import { Logger } from '@nestjs/common';

// Failure tests log expected errors. Set TEST_LOGS=1 to see them.
if (!process.env['TEST_LOGS']) Logger.overrideLogger(false);
