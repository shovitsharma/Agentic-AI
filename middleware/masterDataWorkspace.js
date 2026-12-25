// Master Data is shared by a workspace, exactly like WhatsApp data. A user
// without a workspace still gets a personal workspace keyed by their own id.
export default function masterDataWorkspace(req, _res, next) {
  req.workspaceId = req.user.workspaceId || req.user._id;
  next();
}
