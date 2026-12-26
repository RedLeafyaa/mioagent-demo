import crypto from 'node:crypto';
import http from 'node:http';

export interface BookingRecord {
  bookingId: string;
  guestName: string;
  partySize: number;
  timeSlot: string;
  tableId: string;
  status: 'confirmed' | 'cancelled';
}

export function createRestaurantBookingServer(): http.Server {
  const tables = ['T1(2p)', 'T2(4p)', 'T3(4p)', 'T4(6p)', 'VIP1(8p)'];
  const bookings = new Map<string, BookingRecord>();

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'restaurant-booking-mcp', bookings: bookings.size }));
    }
    if (req.method === 'POST' && url.pathname === '/mcp/call') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const tool = String(body.tool ?? '');
      const args = (body.arguments ?? {}) as Record<string, unknown>;

      if (tool === 'check_tables') {
        const slot = String(args.timeSlot ?? '19:00');
        const used = new Set([...bookings.values()].filter((b) => b.status === 'confirmed' && b.timeSlot === slot).map((b) => b.tableId));
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, timeSlot: slot, availableTables: tables.filter((t) => !used.has(t)) }));
      }
      if (tool === 'create_booking') {
        const slot = String(args.timeSlot ?? '19:00');
        const used = new Set([...bookings.values()].filter((b) => b.status === 'confirmed' && b.timeSlot === slot).map((b) => b.tableId));
        const tableId = tables.find((t) => !used.has(t));
        if (!tableId) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'NO_TABLES_AVAILABLE' }));
        }
        const rec: BookingRecord = {
          bookingId: `BK-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          guestName: String(args.guestName ?? 'Guest'),
          partySize: Number(args.partySize ?? 2),
          timeSlot: slot,
          tableId,
          status: 'confirmed',
        };
        bookings.set(rec.bookingId, rec);
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, booking: rec }));
      }
      if (tool === 'cancel_booking') {
        const rec = bookings.get(String(args.bookingId ?? ''));
        if (!rec) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'BOOKING_NOT_FOUND' }));
        }
        rec.status = 'cancelled';
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, booking: rec }));
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: `UNKNOWN_TOOL:${tool}` }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.RESTAURANT_MCP_PORT ?? '9001');
  createRestaurantBookingServer().listen(port, '127.0.0.1', () => {
    console.log(`[Restaurant Booking MCP] listening on http://127.0.0.1:${port}`);
  });
}