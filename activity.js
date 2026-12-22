import mongoose from 'mongoose';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { protect, optionalAuth, authorize } from './middleware/auth.js';

const browserEvents = ['Visit','Product','CartAdd','LoginPrompt','CheckoutClick','Checkout','OrderConfirmation'];
const schema = new mongoose.Schema({
  at: { type: Date, default: Date.now, expires: 2592000 },
  kind: { type: String, required: true, enum: ['Login', ...browserEvents] },
  account: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  method: { type: String, enum: ['password','google'] },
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
router.post('/', rateLimit({windowMs:60000, limit:120, standardHeaders:true, legacyHeaders:false}),
  optionalAuth, async (req,res) => {
    if (!['https://www.zevrae.com','https://zevrae.com'].includes(req.get('origin')) ||
        !req.is('application/json')) return res.sendStatus(403);
    const {kind,section,source,product,session,consent} = req.body || {};
    if (consent !== true || !browserEvents.includes(kind) ||
        typeof session !== 'string' || !/^[a-f0-9-]{36}$/.test(session) ||
        !['home','product','bag','checkout','collection','other'].includes(section) ||
        !['instagram','facebook','google','other','direct'].includes(source)) return res.sendStatus(400);
    try {
      await Activity.create({
        kind, account:req.user?._id, session, section, source,
        product: typeof product === 'string' && /^[a-f0-9]{24}$/i.test(product) ? product : undefined
      });
      return res.status(204).end();
    } catch { return res.sendStatus(503); }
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
