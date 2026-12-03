// Ticket reminders. Someone sets a reminder on a main ticket (once on a day, or every day from a day); on those days everyone working
// on the ticket (its assignee, collaborators and the people assigned to its work scope) gets a pop-up that stays until they close it.
// Closing it hides it for that person for that day only. A finished ticket (completed / cancelled) shows no reminders.
// Chronos only: nothing here is sent to Trello.
import { Router } from '../router.js';
import { Reminder, Task, Project } from '../models/index.js';
import { authenticate, bad, notFound, forbidden, audit, canViewProject, canCoordinate, isOwner, taskVisible, todayStr } from '../util.js';

export const reminders = Router();
reminders.use(authenticate);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DONE = ['completed', 'cancelled'];
const sameId = (a, b) => !!a && !!b && String(a._id || a) === String(b._id || b);

/** The main ticket a reminder is about, if this user may see it. */
async function loadTicket(user, id) {
  if (!/^[a-f0-9]{24}$/i.test(String(id || ''))) throw bad('Choose a ticket');
  const task = await Task.findById(id);
  if (!task) throw notFound('Task not found');
  const project = await Project.findById(task.project);
  if (!project || !canViewProject(user, project) || !(await taskVisible(user, project, task))) throw notFound('Task not found');
  if (task.parent) throw bad('Reminders are set on the main ticket, not on a work scope item');
  return { task, project };
}

const present = (r) => ({
  id: String(r._id), task: String(r.task), repeat: r.repeat, date: r.date, until: r.until || null, note: r.note || '',
  createdBy: r.createdBy?.name ? { id: String(r.createdBy._id), name: r.createdBy.name } : { id: String(r.createdBy) },
  createdAt: r.createdAt,
});

// The reminders of one ticket (for the ticket panel)
reminders.get('/', async (req, res) => {
  const { task } = await loadTicket(req.user, req.query.task);
  const list = await Reminder.find({ task: task._id }).populate('createdBy', 'name').sort({ date: 1, createdAt: 1 });
  res.json({ items: list.map(present), today: todayStr() });
});

// Set a reminder on a ticket: { task, repeat: 'once' | 'daily', date, until?, note? }
reminders.post('/', async (req, res) => {
  if (req.user.role === 'viewer') throw forbidden('Viewers have read-only access');
  const b = req.body || {};
  const { task, project } = await loadTicket(req.user, b.task);
  const repeat = b.repeat === 'daily' ? 'daily' : 'once';
  const date = String(b.date || '');
  if (!DAY.test(date)) throw bad('Choose the day of the reminder');
  if (date < todayStr()) throw bad('The reminder day cannot be in the past');
  const until = repeat === 'daily' && b.until ? String(b.until) : null;
  if (until && (!DAY.test(until) || until < date)) throw bad('The last day must be on or after the first day');
  const note = String(b.note || '').trim().slice(0, 200);
  if ((await Reminder.countDocuments({ task: task._id })) >= 20) throw bad('This ticket already has 20 reminders. Remove one first.');
  const r = await Reminder.create({ task: task._id, project: project._id, createdBy: req.user._id, repeat, date, until, note });
  await audit(req.user, 'task.reminder', 'Task', task, `Set a reminder on "${task.title}": ${repeat === 'daily' ? `every day from ${date}${until ? ` until ${until}` : ''}` : `on ${date}`}`, { project: project._id });
  await r.populate('createdBy', 'name');
  res.status(201).json(present(r));
});

// Remove a reminder (only the reminder: the ticket itself is never touched). Whoever set it, or the project's manager / lead / owner.
reminders.delete('/:id', async (req, res) => {
  const r = await Reminder.findById(req.params.id);
  if (!r) throw notFound('Reminder not found');
  const { task, project } = await loadTicket(req.user, r.task);
  if (!sameId(r.createdBy, req.user) && !canCoordinate(req.user, project) && !isOwner(req.user)) throw forbidden('Only the person who set this reminder, or the project manager, can remove it');
  await r.deleteOne();
  await audit(req.user, 'task.reminder', 'Task', task, `Removed a reminder from "${task.title}"`, { project: project._id });
  res.json({ ok: true });
});

// The reminders to show to me today: on a ticket that is not done, that I work on, and that I have not closed today.
reminders.get('/due', async (req, res) => {
  const day = todayStr();
  const list = await Reminder.find({
    $or: [
      { repeat: 'once', date: day },
      { repeat: 'daily', date: { $lte: day }, $or: [{ until: null }, { until: { $gte: day } }] },
    ],
    dismissed: { $not: { $elemMatch: { user: req.user._id, day } } },
  }).lean();
  if (!list.length) { res.json({ day, items: [] }); return; }
  const ids = [...new Set(list.map((r) => String(r.task)))];
  const [tickets, viaScope] = await Promise.all([
    Task.find({ _id: { $in: ids }, parent: null, status: { $nin: DONE } }).select('title ticketNumber project assignee collaborators').populate('project', 'name').lean(),
    // work scope items assigned to me that are still open
    Task.find({ parent: { $in: ids }, assignee: req.user._id, status: { $nin: DONE } }).distinct('parent'),
  ]);
  const scoped = new Set(viaScope.map(String));
  const mine = new Map(tickets
    .filter((t) => sameId(t.assignee, req.user) || (t.collaborators || []).some((c) => sameId(c, req.user)) || scoped.has(String(t._id)))
    .map((t) => [String(t._id), t]));
  const items = list.filter((r) => mine.has(String(r.task))).map((r) => {
    const t = mine.get(String(r.task));
    return {
      id: String(r._id), repeat: r.repeat, note: r.note || '', until: r.until || null,
      task: { id: String(t._id), title: t.title, ticketNumber: t.ticketNumber, project: { id: String(t.project?._id || t.project), name: t.project?.name || '' } },
    };
  });
  res.json({ day, items });
});

// I closed this reminder: do not show it to me again today (a daily one comes back tomorrow).
reminders.post('/:id/dismiss', async (req, res) => {
  const day = todayStr();
  const r = await Reminder.findOneAndUpdate(
    { _id: req.params.id, dismissed: { $not: { $elemMatch: { user: req.user._id, day } } } },
    { $push: { dismissed: { $each: [{ user: req.user._id, day }], $slice: -500 } } },
  );
  if (!r && !(await Reminder.exists({ _id: req.params.id }))) throw notFound('Reminder not found');
  res.json({ ok: true });
});
