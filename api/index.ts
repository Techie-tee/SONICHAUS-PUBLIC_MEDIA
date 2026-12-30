/// <reference types="node" />
import express from 'express';
import { apiRouter } from '../server/api/routes.ts';

const app = express();

app.use('/api', apiRouter);

export default app;
