import { Hono } from 'hono';
import {
  getEntryRoutes,
  createEntryRoute,
  updateEntryRoute,
  deleteEntryRoute,
} from '@line-crm/db';
import type { Env } from '../index.js';

const entryRoutes = new Hono<Env>();

// GET /api/entry-routes
entryRoutes.get('/api/entry-routes', async (c) => {
  try {
    const items = await getEntryRoutes(c.env.DB);
    return c.json({
      success: true,
      data: items.map((r) => ({
        id: r.id,
        refCode: r.ref_code,
        name: r.name,
        tagId: r.tag_id,
        scenarioId: r.scenario_id,
        redirectUrl: r.redirect_url,
        isActive: Boolean(r.is_active),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    });
  } catch (err) {
    console.error('GET /api/entry-routes error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/entry-routes
entryRoutes.post('/api/entry-routes', async (c) => {
  try {
    const body = await c.req.json<{
      refCode: string;
      name: string;
      tagId?: string | null;
      scenarioId?: string | null;
      redirectUrl?: string | null;
      isActive?: boolean;
    }>();

    if (!body.refCode || !body.name) {
      return c.json({ success: false, error: 'refCode and name are required' }, 400);
    }

    const route = await createEntryRoute(c.env.DB, body);
    return c.json({
      success: true,
      data: {
        id: route.id,
        refCode: route.ref_code,
        name: route.name,
        tagId: route.tag_id,
        scenarioId: route.scenario_id,
        redirectUrl: route.redirect_url,
        isActive: Boolean(route.is_active),
        createdAt: route.created_at,
        updatedAt: route.updated_at,
      },
    }, 201);
  } catch (err) {
    console.error('POST /api/entry-routes error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PUT /api/entry-routes/:id
entryRoutes.put('/api/entry-routes/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const body = await c.req.json<{
      refCode?: string;
      name?: string;
      tagId?: string | null;
      scenarioId?: string | null;
      redirectUrl?: string | null;
      isActive?: boolean;
    }>();

    const route = await updateEntryRoute(c.env.DB, id, body);
    if (!route) {
      return c.json({ success: false, error: 'Entry route not found' }, 404);
    }

    return c.json({
      success: true,
      data: {
        id: route.id,
        refCode: route.ref_code,
        name: route.name,
        tagId: route.tag_id,
        scenarioId: route.scenario_id,
        redirectUrl: route.redirect_url,
        isActive: Boolean(route.is_active),
        createdAt: route.created_at,
        updatedAt: route.updated_at,
      },
    });
  } catch (err) {
    console.error('PUT /api/entry-routes/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/entry-routes/:id
entryRoutes.delete('/api/entry-routes/:id', async (c) => {
  try {
    await deleteEntryRoute(c.env.DB, c.req.param('id'));
    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/entry-routes/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { entryRoutes };
