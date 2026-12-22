import Order from './models/Order.js';
import mongoose from 'mongoose';
import { Router } from 'express';
import { isIP } from 'node:net';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { protect, optionalAuth, authorize } from './middleware/auth.js';

const browserEvents = ['Visit','Product','CartAdd','LoginPrompt','CheckoutClick','Checkout','OrderConfirmation'];
const schema = new mongoose.Schema({
  at: { type: Date, default: Date.now, expires: 2592000 },
  kind: { type: String, required: true, enum: ['Login', ...browserEvents] },
  account: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  method: { type: String, enum: ['password','google'] },
  order: {type:mongoose.Schema.Types.ObjectId, unique:true, sparse:true, select:false},
  section: String, source: String, product: String, session: String
}, { versionKey: false });
schema.index({ at: -1, _id: -1 });
const Activity = mongoose.models.StoreActivity || mongoose.model('StoreActivity',schema);

// A login row can only be created by the authentication controller.
export async function recordLogin(user,method) {
  try { await Activity.create({ kind:'Login', account:user._id, method }); }
  catch { console.warn('Login audit insert unavailable'); }
}

const router = Router();
// Only accept the nearest forwarded address on private ingress or Render.
// Never trust arbitrary leftmost addresses or a browser-generated session as an IP.
function clientKey(req) {
  const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/,'');
  const behindProxy = process.env.RENDER === 'true' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|::1$)/.test(peer);
  const nearest = behindProxy ? (req.get('x-forwarded-for') || '').split(',').pop().trim() : '';
  return ipKeyGenerator(isIP(nearest) ? nearest : peer);
}
router.post('/', (req,res,next) => {
    if (!['https://www.zevrae.com','https://zevrae.com'].includes(req.get('origin')) ||
        !req.is('application/json')) return res.sendStatus(403);
    const {kind,section,source,session,consent} = req.body || {};
    if (consent !== true || !browserEvents.includes(kind) ||
        typeof session !== 'string' || !/^[a-f0-9-]{36}$/.test(session) ||
        !['home','product','bag','checkout','collection','other'].includes(section) ||
        !['instagram','facebook','google','other','direct'].includes(source)) return res.sendStatus(400);
    return next();
  },
  rateLimit({windowMs:60000, limit:240, keyGenerator:clientKey, standardHeaders:true, legacyHeaders:false}),
  optionalAuth, async (req,res) => {
    const {kind,section,source,product,session,order} = req.body;
    try {
      if (kind === 'OrderConfirmation') {
        if (!req.user || typeof order !== 'string' || !/^[a-f0-9]{24}$/.test(order)) return res.sendStatus(403);
        const verified = await Order.exists({_id:order,user:req.user._id,
          order_status:{$ne:'cancelled'}, $or:[{payment_status:'paid'},
            {payment_method:'cod',order_status:'placed',payment_status:{$nin:['failed','refunded']}}]});
        if (!verified) return res.sendStatus(403);
      }
      await Activity.create({
        order:kind === 'OrderConfirmation' ? order : undefined,
        kind, account:req.user?._id, session, section, source,
        product: typeof product === 'string' && /^[a-f0-9]{24}$/i.test(product) ? product : undefined
      });
      return res.status(204).end();
    } catch (e) { return res.sendStatus(e.code === 11000 ? 204 : 503); }
  });

router.get('/', protect, authorize('admin'), async (req,res,next) => {
  res.set('Cache-Control','private, no-store');
  try {
    const days = [1,7,30].includes(Number(req.query.days)) ? Number(req.query.days) : 1;
    const filter = { at: { $gte: new Date(Date.now()-days*86400000) } };
    const query = {...filter};
    if (['Login',...browserEvents].includes(req.query.kind)) query.kind = req.query.kind;
    if (req.query.before) {
      const [date,id] = String(req.query.before).split('|');
      if (!Number.isFinite(Date.parse(date)) || !/^[a-f0-9]{24}$/.test(id)) return res.sendStatus(400);
      query.$or = [{at:{$lt:new Date(date)}},{at:new Date(date),_id:{$lt:new mongoose.Types.ObjectId(id)}}];
    }
    const [rows, totals] = await Promise.all([
      Activity.find(query).sort({at:-1,_id:-1}).limit(101).populate('account','name').lean(),
      Activity.aggregate([{$match:filter},{$group:{_id:'$kind',count:{$sum:1}}}])
    ]);
    const last = rows[99];
    res.json({rows:rows.slice(0,100),totals,
      before: rows.length > 100 ? last.at.toISOString()+'|'+last._id : null});
  } catch(e) { next(e); }
});
export default router;
