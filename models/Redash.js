import mongoose from "mongoose";

const QuerySchema = new mongoose.Schema({
  queryId: { type: String, required: true },
  queryName: { type: String, required: true }
});

const DashboardSchema = new mongoose.Schema(
  {
    dashboardSlug: { type: String, required: true },
    dashboardName: { type: String, required: true },
    queries: { type: [QuerySchema], default: [] },
    type: { type: String, required: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true }
  },
  { timestamps: true }
);

export default mongoose.model("Dashboard", DashboardSchema);
