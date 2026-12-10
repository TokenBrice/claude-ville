const { createIlluminatorService } = require('../services/illuminatorService');
const { readJsonBody, sendError, sendJson } = require('./httpStatic');

function sendIlluminatorError(res, err, fallbackMessage = 'Illuminator request failed.') {
  if (res.destroyed || res.writableEnded) return;
  const statusCode = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
    ? err.statusCode
    : 500;
  const message = statusCode >= 500
    ? (err?.statusCode === statusCode && err?.message ? err.message : fallbackMessage)
    : (err?.message || fallbackMessage);
  sendError(res, statusCode, message);
}

function createIlluminatorRoutes({ service = createIlluminatorService() } = {}) {
  function handleGetStatus(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    try {
      sendJson(res, 200, service.getStatus());
    } catch (err) {
      sendIlluminatorError(res, err, 'Unable to read illuminator status.');
    }
  }

  function handlePostConfig(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    return readJsonBody(req, res, (body = {}) => {
      try {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendError(res, 400, 'Request body must be a JSON object.');
        }
        if (body.clear === true) {
          return sendJson(res, 200, service.clearApiKey());
        }
        if (typeof body.apiKey === 'string') {
          return sendJson(res, 200, service.saveApiKey(body.apiKey));
        }
        return sendError(res, 400, 'Expected { apiKey } or { clear: true }.');
      } catch (err) {
        return sendIlluminatorError(res, err, 'Unable to update illuminator configuration.');
      }
    });
  }

  function handlePostGenerate(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    return readJsonBody(req, res, async (body = {}) => {
      try {
        const plate = await service.generatePlate(body);
        if (!res.destroyed && !res.writableEnded) {
          sendJson(res, 200, plate);
        }
      } catch (err) {
        sendIlluminatorError(res, err, 'Unable to paint illuminated plate.');
      }
    });
  }

  function handleGetPlates(req, res, parsedUrl) {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const dateKey = parsedUrl?.searchParams?.get('dateKey') || null;
      const plates = service.listPlates({ dateKey });
      sendJson(res, 200, plates);
    } catch (err) {
      sendIlluminatorError(res, err, 'Unable to list illuminated plates.');
    }
  }

  function handleGetPlate(req, res, parsedUrl) {
    try {
      const id = parsedUrl?.searchParams?.get('id') || '';
      const plate = service.getPlateFile(id);
      if (!plate) {
        return sendError(res, 404, 'Plate not found.');
      }
      res.writeHead(200, {
        'Content-Type': plate.contentType,
        'Content-Length': plate.buffer.length,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : plate.buffer);
    } catch (err) {
      sendIlluminatorError(res, err, 'Unable to load illuminated plate.');
    }
  }

  function handlePostDelete(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    return readJsonBody(req, res, (body = {}) => {
      try {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendError(res, 400, 'Request body must be a JSON object.');
        }
        const result = service.deletePlate(body.id);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendIlluminatorError(res, err, 'Unable to delete illuminated plate.');
      }
    });
  }

  return {
    handleGetStatus,
    handlePostConfig,
    handlePostGenerate,
    handleGetPlates,
    handleGetPlate,
    handlePostDelete,
  };
}

module.exports = {
  createIlluminatorRoutes,
};
