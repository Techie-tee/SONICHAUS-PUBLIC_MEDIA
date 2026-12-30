/// <reference types="node" />
import express from 'express';
import { apiRouter } from '../server/api/routes.ts';

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/api', apiRouter);

export default app;
