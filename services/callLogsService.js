import CallLog from "../models/CallLogs.js";
import Contact from "../models/Contact.js";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const parseDynamicData = (data) => {
  if (!data) return {};
  if (typeof data === 'object') return data;
  if (typeof data !== 'string' || !data.trim()) return {};

  try {
    return JSON.parse(data);
  } catch (e) {
    const obj = {};
    data.split(',').forEach((pair) => {
      const parts = pair.split(':').map((s) => s.trim());
      if (parts.length === 2 && parts[0] && parts[1]) {
        obj[parts[0]] = parts[1];
      }
    });
    return Object.keys(obj).length > 0 ? obj : {};
  }
};

class CallLogsService {
  // Per-employee rollup for the My Employees cards. Leads = distinct phones
  // (not raw call count), Qualified = qualified-family outcomes, today = IST
  // calendar day. Single aggregation over the owner's logs — no row windows.
  static async getAgentStats(userId) {
    const istMidnightUtc = dayjs().tz('Asia/Kolkata').startOf('day').utc().toDate();
    const rows = await CallLog.aggregate([
      { $match: { owner: String(userId) } },
      {
        $group: {
          _id: { $ifNull: ['$agent_id', ''] },
          total: { $sum: 1 },
          today: { $sum: { $cond: [{ $gte: ['$created_at', istMidnightUtc] }, 1, 0] } },
          qualified: {
            $sum: {
              $cond: [
                { $regexMatch: { input: { $ifNull: ['$call_outcome', ''] }, regex: /qualif/i } },
                1,
                0,
              ],
            },
          },
          leads: { $addToSet: '$phone_number' },
          last: { $max: '$created_at' },
          hasInbound: { $max: { $cond: [{ $eq: [{ $toLower: { $ifNull: ['$call_type', ''] } }, 'inbound'] }, 1, 0] } },
          hasBulk: {
            $max: {
              $cond: [
                { $and: [{ $ne: ['$campaign_name', null] }, { $ne: ['$campaign_name', ''] }] },
                1,
                0,
              ],
            },
          },
          hasInstant: {
            $max: {
              $cond: [
                {
                  $and: [
                    { $ne: [{ $toLower: { $ifNull: ['$call_type', ''] } }, 'inbound'] },
                    { $or: [{ $eq: ['$campaign_name', null] }, { $eq: ['$campaign_name', ''] }] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]);
    const out = {};
    for (const r of rows) {
      if (!r._id) continue;
      const channels = [];
      if (r.hasInbound) channels.push('Inbound');
      if (r.hasBulk) channels.push('Campaigns');
      if (r.hasInstant) channels.push('Instant');
      out[String(r._id)] = {
        today: r.today,
        total: r.total,
        qualified: r.qualified,
        leads: (r.leads || []).filter(Boolean).length,
        last: r.last || null,
        channels,
      };
    }
    return out;
  }

  static convertISTToUTC(istDate, timeOfDay = 'start') {
    if (!istDate) return null;
    
    const date = dayjs.tz(istDate, 'Asia/Kolkata');
    if (!date.isValid()) {
      throw new Error(`Invalid date format: ${istDate}`);
    }
    
    const adjustedDate = timeOfDay === 'end' ? date.endOf('day') : date.startOf('day');
    
    return adjustedDate.utc().toDate();
  }

  static formatDateForIST(date) {
    if (!date) return null;
    return {
      utc: dayjs(date).utc().format(),
      ist: dayjs(date).tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss'),
      istDate: dayjs(date).tz('Asia/Kolkata').format('YYYY-MM-DD'),
      istTime: dayjs(date).tz('Asia/Kolkata').format('HH:mm:ss'),
    };
  }

  static processCallLogsWithIST(callLogs) {
    return callLogs.map((log) => {
      const parsedDynamicData = parseDynamicData(log.rawDynamicData);
      return {
        ...log,
        dynamicData: parsedDynamicData,
        rawDynamicData: undefined,
        created_at_ist: this.formatDateForIST(log.created_at),
        start_time_ist: this.formatDateForIST(log.start_time),
        end_time_ist: this.formatDateForIST(log.end_time),
        callback_date_ist: log.callback_date ? this.formatDateForIST(log.callback_date) : null,
      };
    });
  }

  static buildCallLogsPipeline(matchFilter, includeContacts = true) {
    const pipeline = [
      { $match: matchFilter },
    ];

    if (includeContacts) {
      pipeline.push(
        {
          $addFields: {
            batchCallObjId: {
              $cond: {
                if: {
                  $and: [
                    { $ne: ["$batch_call_id", null] },
                    { $ne: ["$batch_call_id", ""] },
                  ],
                },
                then: { $toObjectId: "$batch_call_id" },
                else: null,
              },
            },
          },
        },
        // Lookup contacts that match BOTH batchCallId and phoneNumber
        {
          $lookup: {
            from: "contacts",
            let: { batchId: "$batchCallObjId", phone: "$phone_number" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$batchCallId", "$$batchId"] },
                      { $eq: ["$phoneNumber", "$$phone"] },
                    ],
                  },
                },
              },
              { $limit: 1 },
            ],
            as: "contact_info",
          },
        },
        {
          $addFields: {
            contact_info: { $arrayElemAt: ["$contact_info", 0] },
          },
        },
        {
          $addFields: {
            rawDynamicData: {
              $cond: {
                if: {
                  $and: [
                    { $ne: ["$contact_info.dynamicData", null] },
                    { $ne: ["$contact_info.dynamicData", ""] },
                  ],
                },
                then: "$contact_info.dynamicData",
                else: {
                  $cond: {
                    if: {
                      $and: [
                        { $ne: ["$dynamicData", null] },
                        { $ne: ["$dynamicData", ""] },
                      ],
                    },
                    then: "$dynamicData",
                    else: {},
                  },
                },
              },
            },
          },
        },
        {
          $project: {
            batchCallObjId: 0,
            contact_info: 0,
          },
        }
      );
    }

    return pipeline;
  }

  static buildBaseFilter(userId, additionalFilters = {}) {
    // Owner scoping is the filter. Never gate on is_batch_call here: false
    // means instant/single/test calls, and excluding them hid tarani + every
    // instant call from Conversations, Leads, Performance and Dashboard.
    return {
      owner: userId,
      ...additionalFilters,
    };
  }

  static buildDateFilter(date) {
    if (!date) return {};
    
    try {
      const istDate = dayjs.tz(date, 'Asia/Kolkata');
      
      if (!istDate.isValid()) {
        throw new Error("Invalid date format");
      }
      
      const startOfDayIST = istDate.startOf('day');
      const endOfDayIST = istDate.endOf('day');
      
      const startOfDayUTC = startOfDayIST.utc().toDate();
      const endOfDayUTC = endOfDayIST.utc().toDate();
      
      
      return {
        created_at: {
          $gte: startOfDayUTC,
          $lte: endOfDayUTC,
        },
      };
    } catch (error) {
      throw new Error(`Invalid date format: ${error.message}`);
    }
  }

  // Apply query filters
  static applyQueryFilters(filter, queryParams) {
   
     if (queryParams.startDate && queryParams.endDate) {
      // ponytail: parse as IST calendar days so FE YYYY-MM-DD matches BE windows
      const startDateUTC = dayjs.tz(queryParams.startDate, 'Asia/Kolkata').startOf('day').utc().toDate();
      const endDateUTC = dayjs.tz(queryParams.endDate, 'Asia/Kolkata').endOf('day').utc().toDate();
      filter.created_at = {$gte: startDateUTC,
      $lte: endDateUTC};
    }
    if (queryParams.duration && queryParams.duration.trim()) {
    const match = queryParams.duration.trim().match(/^([<>=])\s*(\d+)$/);

  if (match) {
    const [, op, num] = match;
    const value = parseInt(num, 10);

    const operatorMap = {
      ">": { $gt: value },
      "<": { $lt: value },
      "=": value
    };

    filter.call_duration_seconds = operatorMap[op];
  } else {
    filter.call_duration_seconds = { $gte: parseInt(queryParams.duration, 10) };
  }
    }
    if (queryParams.campaign && queryParams.campaign !== "All") {
      filter.campaign_name = queryParams.campaign;
    }
   
    if (queryParams.userName && queryParams.userName.trim()) {
      filter.user_name = new RegExp(queryParams.userName.trim(), 'i');
    }

    
    if (queryParams.agentName && queryParams.agentName !== "All") {
      filter.agentDisplayName = queryParams.agentName;
    } 

    if (queryParams.outcome && queryParams.outcome !== "All") {
      filter.call_outcome = queryParams.outcome;
    }

    
    if (queryParams.callStatus && queryParams.callStatus !== "All") {
      filter.call_status = queryParams.callStatus;
    }

    if (queryParams.callType && queryParams.callType !== "All") {
      if (queryParams.callType === "inbound") {
        filter.call_type = "inbound";
      } else if (queryParams.callType === "outbound") {
       filter.call_type = "outbound";
      }
    }

    if (queryParams.callbackFilter && queryParams.callbackFilter !== "all") {
      if (queryParams.callbackFilter === "true" || queryParams.callbackFilter === "scheduled") {
        filter.callback_scheduled = true;
      } else if (queryParams.callbackFilter === "false" || queryParams.callbackFilter === "not_scheduled") {
        filter.callback_scheduled = false;
      }
    }

    // ponytail: channel=inbound/instant/bulk derived the same way as FE channelOf()
    if (queryParams.channel && queryParams.channel !== "All channels" && queryParams.channel !== "All") {
      const ch = String(queryParams.channel).toLowerCase();
      if (ch === "inbound") filter.call_type = "inbound";
      else if (ch === "instant") {
        filter.call_type = { $ne: "inbound" };
        filter.$and = [...(filter.$and || []), { $or: [{ campaign_name: null }, { campaign_name: "" }] }];
      } else if (ch === "bulk") {
        filter.campaign_name = { $nin: [null, ""] };
      }
    }

    return filter;
  }

  static processCallLogs(callLogs) {
    return callLogs.map((log) => {
      const parsedDynamicData = parseDynamicData(log.rawDynamicData);
      return {
        ...log,
        dynamicData: parsedDynamicData,
        rawDynamicData: undefined,
      };
    });
  }

  static async getCallLogsByCampaign(userId, campaignName, options = {}) {
    const { limit = 100, page = 1 } = options;
    const skip = (page - 1) * limit;

    const matchFilter = this.buildBaseFilter(userId, { campaign_name: campaignName });
    const pipeline = this.buildCallLogsPipeline(matchFilter);
    
    pipeline.push({ $sort: { created_at: -1 } });
    
    if (skip > 0) pipeline.push({ $skip: skip });
    pipeline.push({ $limit: limit });

    const callLogs = await CallLog.aggregate(pipeline);
    return this.processCallLogsWithIST(callLogs);
  }

  static async getAllCallLogs(userId, options = {}) {
    const { limit = 50, page = 1, date } = options;
    const skip = (page - 1) * limit;

    let matchFilter = this.buildBaseFilter(userId);
    
    if (date) {
      const dateFilter = this.buildDateFilter(date);
      matchFilter = { ...matchFilter, ...dateFilter };
    }

    const pipeline = this.buildCallLogsPipeline(matchFilter);
    pipeline.push({ $sort: { created_at: -1 } });
    
    if (skip > 0) pipeline.push({ $skip: skip });
    pipeline.push({ $limit: limit });

    const callLogs = await CallLog.aggregate(pipeline);
    const processedCallLogs = this.processCallLogsWithIST(callLogs);

    return {
      data: processedCallLogs,
      pagination: {
        page,
        limit,
        hasMore: processedCallLogs.length === limit,
      },
      // Add IST timezone info
      timezone: 'Asia/Kolkata',
      currentTimeIST: dayjs().tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss'),
    };
  }

  static async getSpecificDayCallLogs(userId, date, queryParams = {}, options = {}) {
    const { limit = 10, page = 1 } = options;

    if (!date) {
      throw new Error("Date is required");
    }

    let filter = this.buildBaseFilter(userId);
    const dateFilter = this.buildDateFilter(date);
    filter = { ...filter, ...dateFilter };

    filter = this.applyQueryFilters(filter, queryParams);

    const data = await CallLog.find(filter)
      .skip((page - 1) * limit)
      .limit(limit)
      .sort({ created_at: -1 });

    const total = await CallLog.countDocuments(filter);
    const totalConnected = await CallLog.countDocuments({ ...filter, answered: true });

    const averageCallDuration = await this.calculateAverageCallDuration(filter);

    const processedData = data.map(log => ({
      ...log.toObject(),
      created_at_ist: this.formatDateForIST(log.created_at),
      start_time_ist: this.formatDateForIST(log.start_time),
      end_time_ist: this.formatDateForIST(log.end_time),
      callback_date_ist: log.callback_date ? this.formatDateForIST(log.callback_date) : null,
    }));

    return {
      data: processedData,
      total,
      totalConnected,
      averageCallDuration,
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      timezone: 'Asia/Kolkata',
      currentTimeIST: dayjs().tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss'),
      queryDate: date,
      queryDateIST: dayjs(date).tz('Asia/Kolkata').format('YYYY-MM-DD'),
    };
  }


   static async getSpecificDateCallLogs(userId, queryParams = {}, options = {}) {
    const { limit = 10, page = 1 } = options;

    let filter = this.buildBaseFilter(userId);

    if (queryParams.phoneNumber) {
      filter.phone_number = { $regex: queryParams.phoneNumber, $options: 'i' };
    }

    filter = this.applyQueryFilters(filter, queryParams);

    if (queryParams.startDate === '' || queryParams.endDate === '') {
      return {
        data: [],
        total: 0,
        totalConnected: 0,
        averageCallDuration: 0,
        connectionRate: '0',
        missFailCall: 0,
        avgAuditScore: null,
        pagination: { page, limit, totalPages: 0 },
        timezone: 'Asia/Kolkata',
        currentTimeIST: dayjs().tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss'),
        queryDate: new Date(),
        queryDateIST: dayjs().tz('Asia/Kolkata').format('YYYY-MM-DD'),
      };
    }

    const data = await CallLog.find(filter)
      .skip((page - 1) * limit)
      .limit(limit)
      .sort({ created_at: -1 });

    const date = new Date();
    const total = await CallLog.countDocuments(filter);
    const totalConnected = await CallLog.countDocuments({ ...filter, answered: true });
    // ponytail: distinct-phone lead count so FE dedup matches BE
    const totalLeads = (await CallLog.distinct('phone_number', filter)).filter(Boolean).length;
    const connectionRate = total > 0 ? (Math.round((totalConnected / total) * 100 * 10) / 10).toFixed(2) : '0';
    const missFailCall = total - totalConnected;
    const averageCallDuration = await this.calculateAverageCallDuration(filter);

    const avgAuditScoreAgg = await CallLog.aggregate([
      { $match: { ...filter, 'audit.overall_score': { $exists: true, $ne: null } } },
      { $group: { _id: null, averageOverallScore: { $avg: '$audit.overall_score' } } }
    ]);

    const avgAuditScore = avgAuditScoreAgg.length > 0
      ? Number(avgAuditScoreAgg[0].averageOverallScore.toFixed(1))
      : null;

    const processedData = data.map(log => ({
      ...log.toObject(),
      created_at_ist: this.formatDateForIST(log.created_at),
      start_time_ist: this.formatDateForIST(log.start_time),
      end_time_ist: this.formatDateForIST(log.end_time),
      callback_date_ist: log.callback_date ? this.formatDateForIST(log.callback_date) : null,
    }));

    return {
      data: processedData,
      total,
      totalLeads,
      totalConnected,
      averageCallDuration,
      connectionRate,
      missFailCall,
      avgAuditScore,
      pagination: { page, limit, totalPages: Math.ceil(total / limit) },
      timezone: 'Asia/Kolkata',
      currentTimeIST: dayjs().tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss'),
      queryDate: date,
      queryDateIST: dayjs(date).tz('Asia/Kolkata').format('YYYY-MM-DD'),
    };
  }

  static async calculateAverageCallDuration(filter) {
    const connectedCallsWithDuration = await CallLog.aggregate([
      {
        $match: {
          ...filter,
          answered: true,
          call_duration_seconds: { $exists: true, $ne: null, $gt: 0 },

        }
      },
      {
        $group: {
          _id: null,
          totalDuration: { $sum: "$call_duration_seconds" },
          count: { $sum: 1 }
        }
      }
    ]);

    return connectedCallsWithDuration.length > 0
      ? Math.round(connectedCallsWithDuration[0].totalDuration / connectedCallsWithDuration[0].count)
      : 0;
  }

  static async getCallMetadata(userId, options = {}) {
    const { timeframe = '30d', recentLimit = 10 } = options;

    const now = dayjs().tz('Asia/Kolkata');
    
    let dateFrom;

    switch (timeframe) {
      case '1d':
        dateFrom = now.startOf('day').utc().toDate();
        break;
      case '7d':
        dateFrom = now.subtract(6, 'day').startOf('day').utc().toDate();
        break;
      case '30d':
        dateFrom = now.subtract(29, 'day').startOf('day').utc().toDate();
        break;
      case '90d':
        dateFrom = now.subtract(89, 'day').startOf('day').utc().toDate();
        break;
      default:
        dateFrom = now.subtract(29, 'day').startOf('day').utc().toDate();
    }

    const pipeline = [
      {
        $match: {
          owner: userId,
          created_at: { $gte: dateFrom },
        },
      },
      {
        $facet: {
          stats: [
            {
              $group: {
                _id: null,
                totalCalls: { $sum: 1 },
                totalConnected: {
                  $sum: {
                    $cond: [
                      {
                        $or: [
                          { $eq: ["$answered", true] },
                          { $eq: ["$call_status", "connected"] },
                          { $eq: ["$call_status", "completed"] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                totalDuration: {
                  $sum: {
                    $cond: [
                      {
                        $or: [
                          { $eq: ["$answered", true] },
                          { $eq: ["$call_status", "connected"] },
                          { $eq: ["$call_status", "completed"] },
                        ],
                      },
                      { $ifNull: ["$call_duration_seconds", 0] },
                      0,
                    ],
                  },
                },
              },
            },
          ],
          statusCounts: [
            {
              $group: {
                _id: "$call_status",
                count: { $sum: 1 },
              },
            },
          ],
          outcomeCounts: [
            {
              $group: {
                _id: "$call_outcome",
                count: { $sum: 1 },
              },
            },
          ],
          dailyTrends: [
            {
              $group: {
                _id: {
                  $dateToString: { 
                    format: "%Y-%m-%d", 
                    date: "$created_at",
                    timezone: "Asia/Kolkata"  
                  },
                },
                callCount: { $sum: 1 },
                connectedCount: {
                  $sum: {
                    $cond: [
                      {
                        $or: [
                          { $eq: ["$answered", true] },
                          { $eq: ["$call_status", "connected"] },
                          { $eq: ["$call_status", "completed"] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                duration: {
                  $sum: {
                    $cond: [
                      {
                        $or: [
                          { $eq: ["$answered", true] },
                          { $eq: ["$call_status", "connected"] },
                          { $eq: ["$call_status", "completed"] },
                        ],
                      },
                      { $ifNull: ["$call_duration_seconds", 0] },
                      0,
                    ],
                  },
                },
              },
            },
            { $sort: { _id: 1 } },
          ],
          hourlyDistribution: [
            {
              $group: {
                _id: { $hour: "$created_at" },
                count: { $sum: 1 },
              },
            },
            { $sort: { count: -1 } },
            { $limit: 3 },
          ],
        },
      },
    ];

    const result = await CallLog.aggregate(pipeline);
    const data = result[0] || {};

    const stats = data.stats?.[0] || {};
    const statusCounts = data.statusCounts || [];
    const outcomeCounts = data.outcomeCounts || [];
    const dailyTrends = data.dailyTrends || [];
    const hourlyDistribution = data.hourlyDistribution || [];

    const totalCalls = stats.totalCalls || 0;
    const totalConnected = stats.totalConnected || 0;
    const totalDuration = stats.totalDuration || 0;
    const connectionRate = totalCalls > 0 ? (totalConnected / totalCalls) * 100 : 0;
    const averageDuration = totalConnected > 0 ? totalDuration / totalConnected : 0;

    const callsByStatus = {};
    statusCounts.forEach(item => {
      callsByStatus[item._id || 'unknown'] = item.count;
    });

    const callsByOutcome = {};
    outcomeCounts.forEach(item => {
      callsByOutcome[item._id || 'unknown'] = item.count;
    });

    const formattedDailyTrends = dailyTrends.map(day => ({
      date: day._id,  // This is already IST date from aggregation
      callCount: day.callCount,
      duration: day.duration,
      connectionRate: day.callCount > 0 ? (day.connectedCount / day.callCount) * 100 : 0,
    }));

    const peakHours = hourlyDistribution.map(hour => {
      const hourStr = hour._id.toString().padStart(2, '0');
      return `${hourStr}:00`;
    });

    return {
      totalCalls,
      totalConnected,
      totalDuration,
      averageDuration: Math.round(averageDuration),
      connectionRate: Math.round(connectionRate * 100) / 100,
      peakHours,
      callsByStatus,
      callsByOutcome,
      dailyTrends: formattedDailyTrends,
      recentCalls: [],
      timezone: 'Asia/Kolkata',
      currentTimeIST: dayjs().tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss'),
      queryPeriod: {
        timeframe,
        dateFromIST: dayjs(dateFrom).tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss'),
        dateFromUTC: dateFrom.toISOString(),
      },
    };
  }

  static async getAnalyticsData(userId, timeframe = "1m") {
    const tf = timeframe.toLowerCase();
    const now = dayjs().tz('Asia/Kolkata');
    let dateFrom, dateTo, daysToFill;

    switch (tf) {
      case "1d":
        dateFrom = now.startOf('day').utc().toDate();
        dateTo = now.endOf('day').utc().toDate();
        daysToFill = 1;
        break;
      case "7d":
        dateFrom = now.subtract(6, 'day').startOf('day').utc().toDate();
        dateTo = now.endOf('day').utc().toDate();
        daysToFill = 7;
        break;
      case "1lm":
        const prevMonth = now.subtract(1, 'month');
        dateFrom = prevMonth.startOf('month').utc().toDate();
        dateTo = prevMonth.endOf('month').utc().toDate();
        daysToFill = prevMonth.daysInMonth();
        break;
      case "1m":
      default:
        dateFrom = now.startOf('month').utc().toDate();
        dateTo = now.endOf('day').utc().toDate();
        daysToFill = now.date();
        break;
    }

    const pipeline = [
      {
        $match: {
          owner: userId,
          created_at: { $gte: dateFrom, $lte: dateTo },
        },
      },
      {
        $facet: {
          dailyCounts: [
            {
              $group: {
                _id: { 
                  $dateToString: { 
                    format: "%Y-%m-%d", 
                    date: "$created_at",
                    timezone: "Asia/Kolkata"
                  } 
                },
                count: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
          ],
          stats: [
            {
              $group: {
                _id: null,
                totalCalls: { $sum: 1 },
                connectedCalls: {
                  $sum: {
                    $cond: [
                      {
                        $or: [
                          { $eq: ["$answered", true] },
                          { $eq: ["$call_status", "connected"] },
                          { $eq: ["$call_status", "completed"] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                qualifiedLeadsOnly: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          // ponytail: substring match like FE (qualified, qualified_vedabay, etc.)
                          { $regexMatch: { input: { $ifNull: ["$call_outcome", ""] }, regex: /qualif/i } },
                          {
                            $or: [
                              { $eq: ["$answered", true] },
                              { $eq: ["$call_status", "connected"] },
                              { $eq: ["$call_status", "completed"] },
                            ],
                          },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                callbackScheduledOnly: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $eq: ["$callback_scheduled", true] },
                          {
                            $or: [
                              { $eq: ["$answered", true] },
                              { $eq: ["$call_status", "connected"] },
                              { $eq: ["$call_status", "completed"] },
                            ],
                          },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                totalTalkSeconds: {
                  $sum: {
                    $cond: [
                      {
                        $or: [
                          { $eq: ["$answered", true] },
                          { $eq: ["$call_status", "connected"] },
                          { $eq: ["$call_status", "completed"] },
                        ],
                      },
                      { $ifNull: ["$call_duration_seconds", 0] },
                      0,
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    ];

    const resultArr = await CallLog.aggregate(pipeline);
    const result = resultArr[0] || {};
    const stats = (result.stats && result.stats[0]) || {};

    const dailyCounts = result.dailyCounts || [];
    const countMap = Object.fromEntries(dailyCounts.map((d) => [d._id, d.count]));

    let filledInsights = [];
    if (tf === "1d") {
      const key = dateFrom.toISOString().slice(0, 10);
      filledInsights.push({ day: key, count: countMap[key] || 0 });
    } else {
      let iterUTC = new Date(dateFrom);
      for (let i = 0; i < daysToFill; i++) {
        const key = iterUTC.toISOString().slice(0, 10);
        filledInsights.push({ day: key, count: countMap[key] || 0 });
        iterUTC.setUTCDate(iterUTC.getUTCDate() + 1);
      }
    }

    return {
      callInsights: filledInsights,
      totalCalls: stats.totalCalls || 0,
      connectedCalls: stats.connectedCalls || 0,
      qualifiedLeads: stats.qualifiedLeadsOnly || 0,
      callbackLeads: stats.callbackScheduledOnly || 0,
      averageTalkTimeSeconds:
        stats.connectedCalls && stats.connectedCalls > 0
          ? Math.round((stats.totalTalkSeconds || 0) / stats.connectedCalls)
          : 0,
    };
  }

  static async getCallLogsByDateRange(userId, startDate, endDate) {
    if (!startDate || !endDate) {
      throw new Error("StartDate and EndDate are required");
    }

    try {
      const startDateUTC = dayjs.tz(startDate, 'Asia/Kolkata').startOf('day').utc().toDate();
      const endDateUTC = dayjs.tz(endDate, 'Asia/Kolkata').endOf('day').utc().toDate();
      
      const callLogs = await CallLog.find({
        created_at: {
          $gte: startDateUTC,
          $lte: endDateUTC
        },
        owner: userId
      });

      return callLogs.map((log) => {
        const parsedDynamicData = parseDynamicData(log.rawDynamicData);
        return {
          ...log.toObject(),
          dynamicData: parsedDynamicData,
          rawDynamicData: undefined,
        };
      });
    } catch (error) {
      throw new Error(`Invalid date format: ${error.message}`);
    }
  }

  static async getCallLogsForExport(userId, queryParams = {}) {
    let filter = this.buildBaseFilter(userId);
   
    filter = { ...filter };

    filter = this.applyQueryFilters(filter, queryParams);

    const data = await CallLog.find(filter);
    
    if (!data || data.length === 0) {
      throw new Error("No call logs found for the specified date");
    }

    return data;
  }

  static async generateCSVData(callLogs) {
    const additionalFields = new Set();

    const headers = [
      "S.No", "Agent Name", "Campaign Name", "Customer Name", "Phone Number", "Call Type",
      "Call Status", "Call Outcome", "Call Audit Score", "Start Time", "End Time", "Call Duration (seconds)",
      "Callback Required", "Callback Details", "Callback Notes", "Remarks"
    ];
    callLogs.forEach(log => {
      if (Array.isArray(log.answers)) {
        log.answers.forEach(ans => {
          if (ans && ans.field && !headers.includes(ans.field)) {
            additionalFields.add(ans.field);
          }
        });
      }
    });
    headers.push(...additionalFields);

    const escapeCSVValue = (value) => {
      if (value === null || value === undefined) {
        return "NA";
      }
      
      const stringValue = String(value);
      
      // If the value contains comma, newline, or quotes, wrap it in quotes and escape internal quotes
      if (stringValue.includes(',') || stringValue.includes('\n') || stringValue.includes('\r') || stringValue.includes('"')) {
        return `"${stringValue.replace(/"/g, '""')}"`;
      }
      
      return stringValue;
    };

    const rows = await Promise.all(callLogs.map(async (log, index) => {

      const customerName = await Contact.findOne({ phoneNumber: log.phone_number, owner: log.owner });
      if (customerName) {
        log.customer_name = log.customer_name || customerName?.dynamicData?.Name || "Unknown Customer";
      }
      let fieldValue = [];
      for (const field of additionalFields) {
        const captured = Array.isArray(log.answers) ? log.answers.find((answer) => answer?.field === field) : null;
        fieldValue.push({ field: captured?.answer ?? captured?.value ?? log[field] ?? "NA" });
      }

      return [
        index + 1,
        escapeCSVValue(log.agentDisplayName || "Unknown Agent"),
        escapeCSVValue(log.campaign_name || "Unknown Campaign"),
        escapeCSVValue(log.customer_name || "Unknown Customer"),
        escapeCSVValue(log.phone_number || "Unknown Number"),
        escapeCSVValue(log.call_type || "Unknown"),
        escapeCSVValue(log.call_status || "Unknown"),
        log.call_outcome === "qualified_vedabay" ? "ordered" : log.call_outcome || "no_outcome",
        escapeCSVValue(log.audit?.overall_score || "NA"),
        escapeCSVValue(log.start_time || "NA"),
        escapeCSVValue(log.end_time || "NA"),
        escapeCSVValue(log.call_duration_seconds || "NA"),
        log.callback_scheduled ? "Yes" : "No",
        escapeCSVValue(log.callback_date ? log.callback_date + " at " + log.callback_time : "NA"),
        escapeCSVValue(log.callback_notes || "NA"),
        escapeCSVValue(log.call_summary || "NA"),
        ...fieldValue.map(f => escapeCSVValue(f.field))
      ];
    }));

    return { headers, rows };
  }
}

export default CallLogsService;
