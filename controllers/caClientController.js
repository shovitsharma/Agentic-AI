import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaDeadline from '../models/CaDeadline.js';
import CaTask from '../models/CaTask.js';
import CaComplianceRule from '../models/CaComplianceRule.js';
import CaSettings from '../models/CaSettings.js';
import logger from '../utils/logger.js';

/**
 * CA Client Controller
 * Handles client onboarding with multi-service configuration
 */

/**
 * GET /api/ca/clients
 * List clients with filtering
 */
export async function getClients(req, res) {
  try {
    const {
      search,
      stage,
      service,
      assignedEmployeeId,
      page = 1,
      limit = 50
    } = req.query;

    const owner = req.user._id;
    
    const query = { owner, archived: false };
    
    if (stage) query.stage = stage;
    if (assignedEmployeeId) query.assignedEmployeeId = assignedEmployeeId;
    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { phone: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } }
      ];
    }
    if (service) {
      query['servicesConfig.serviceId'] = service;
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    const [clients, total] = await Promise.all([
      CaClient.find(query)
        .populate('assignedEmployeeId', 'name email')
        .populate('branchId', 'name code')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit)),
      CaClient.countDocuments(query)
    ]);

    res.json({
      success: true,
      data: {
        clients,
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        pages: Math.ceil(total / parseInt(limit))
      }
    });

  } catch (error) {
    logger.error('Error in getClients:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * GET /api/ca/clients/:id
 * Get single client with full details
 */
export async function getClient(req, res) {
  try {
    const { id } = req.params;
    const owner = req.user._id;

    const client = await CaClient.findOne({ _id: id, owner })
      .populate('assignedEmployeeId', 'name email')
      .populate('branchId', 'name code');

    if (!client) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }

    // Get engagements
    const engagements = await CaEngagement.find({ client: id, owner });

    res.json({ 
      success: true, 
      data: {
        ...client.toObject(),
        engagements
      }
    });

  } catch (error) {
    logger.error('Error in getClient:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * POST /api/ca/clients
 * Create new client with multi-service configuration
 */
export async function createClient(req, res) {
  try {
    const {
      name,
      phone,
      email,
      stage = 'onboarding',
      assignedEmployeeId,
      branchId,
      servicesConfig = [],
      billingProfile,
      profile,
      notes
    } = req.body;

    const owner = req.user._id;

    // Validate required fields
    if (!name || !phone) {
      return res.status(400).json({ 
        success: false, 
        message: 'Name and phone are required' 
      });
    }

    // Create client
    const client = new CaClient({
      owner,
      name,
      phone,
      email,
      stage,
      assignedEmployeeId: assignedEmployeeId || null,
      branchId: branchId || null,
      servicesConfig,
      billingProfile,
      profile,
      notes: notes || '',
      whatsappConsent: {
        status: 'opted_in',
        at: new Date(),
        source: 'onboarding',
        note: 'Opted in during onboarding'
      },
      dataConsent: {
        status: 'consented',
        at: new Date(),
        source: 'onboarding'
      }
    });

    await client.save();

    logger.info(`Client ${name} created with ${servicesConfig.length} services`);

    // Load CA settings to get default prices if not provided
    const settings = await CaSettings.findOne({ owner }).lean();
    const serviceCatalog = Array.isArray(settings?.serviceTypes) ? settings.serviceTypes : [];

    // Create engagements for each service
    const currentFY = getCurrentFinancialYear();
    const engagements = [];

    for (const serviceConfig of servicesConfig) {
      const rawPrice = serviceConfig.feePaise ?? serviceConfig.pricePaise;
      let pricePaise = null;
      if (rawPrice !== undefined && rawPrice !== null && rawPrice !== '') {
        const num = Number(rawPrice);
        if (Number.isFinite(num) && num >= 0) pricePaise = Math.round(num);
      }
      if (pricePaise === null) {
        const defaultService = serviceCatalog.find(
          (item) => item.name?.trim().toLowerCase() === String(serviceConfig.serviceName || '').trim().toLowerCase()
        );
        pricePaise = defaultService?.pricePaise ?? null;
      }

      const engagement = new CaEngagement({
        owner,
        client: client._id,
        service: serviceConfig.serviceName,
        financialYear: currentFY,
        status: 'active',
        assignedEmployeeId: assignedEmployeeId || null,
        requiredDocs: [],
        pricePaise,
        notes: `Auto-created for ${serviceConfig.serviceName}`
      });

      await engagement.save();
      engagements.push(engagement);

      // Auto-create compliance tasks if enabled
      if (serviceConfig.autoCreateComplianceTasks) {
        await generateComplianceTasks(client, engagement, serviceConfig);
      }
    }

    logger.info(`Created ${engagements.length} engagements and compliance tasks for client ${name}`);

    res.status(201).json({ 
      success: true, 
      data: client,
      engagements
    });

  } catch (error) {
    logger.error('Error in createClient:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * PATCH /api/ca/clients/:id
 * Update client including servicesConfig and billingProfile
 */
export async function updateClient(req, res) {
  try {
    const { id } = req.params;
    const updates = req.body;
    const owner = req.user._id;

    const client = await CaClient.findOne({ _id: id, owner });
    if (!client) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }

    // Update fields
    const allowedUpdates = [
      'name', 'phone', 'email', 'stage', 'assignedEmployeeId', 'branchId',
      'servicesConfig', 'billingProfile', 'profile', 'notes', 'whatsappConsent', 'dataConsent'
    ];

    allowedUpdates.forEach(field => {
      if (updates[field] !== undefined) {
        client[field] = updates[field];
      }
    });

    await client.save();

    logger.info(`Client ${client.name} updated`);

    res.json({ success: true, data: client });

  } catch (error) {
    logger.error('Error in updateClient:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * DELETE /api/ca/clients/:id
 * Archive client
 */
export async function deleteClient(req, res) {
  try {
    const { id } = req.params;
    const owner = req.user._id;

    const client = await CaClient.findOne({ _id: id, owner });
    if (!client) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }

    client.archived = true;
    await client.save();

    logger.info(`Client ${client.name} archived`);

    res.json({ success: true, message: 'Client archived' });

  } catch (error) {
    logger.error('Error in deleteClient:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Helper function: Generate compliance tasks for a client service
 */
async function generateComplianceTasks(client, engagement, serviceConfig) {
  try {
    const owner = client.owner;
    const currentFY = getCurrentFinancialYear();

    // Find matching compliance rules
    const rules = await CaComplianceRule.find({
      owner,
      service: serviceConfig.serviceName,
      frequency: serviceConfig.frequency,
      active: true
    });

    logger.info(`Found ${rules.length} compliance rules for ${serviceConfig.serviceName}`);

    // Generate deadlines for the current financial year
    for (const rule of rules) {
      const deadlines = calculateDeadlinesForRule(rule, currentFY, serviceConfig);
      
      for (const deadlineData of deadlines) {
        // Check if deadline already exists
        const existing = await CaDeadline.findOne({
          owner,
          client: client._id,
          engagement: engagement._id,
          periodKey: deadlineData.periodKey
        });

        if (existing) {
          logger.info(`Deadline already exists for ${deadlineData.periodKey}`);
          continue;
        }

        // Create deadline
        const deadline = new CaDeadline({
          owner,
          client: client._id,
          engagement: engagement._id,
          rule: rule._id,
          ruleName: rule.name,
          service: rule.service,
          frequency: rule.frequency,
          financialYear: currentFY,
          periodKey: deadlineData.periodKey,
          periodLabel: deadlineData.periodLabel,
          dueAt: deadlineData.dueAt,
          status: 'upcoming',
          assignedTo: client.assignedEmployeeId || null
        });

        await deadline.save();
        logger.info(`Created deadline ${rule.name} for ${deadlineData.periodLabel}`);
      }
    }

  } catch (error) {
    logger.error('Error generating compliance tasks:', error);
    throw error;
  }
}

/**
 * Helper function: Calculate deadlines for a compliance rule
 */
function calculateDeadlinesForRule(rule, financialYear, serviceConfig) {
  const deadlines = [];
  const [startYear] = financialYear.split('-').map(y => parseInt(y));
  
  // FY runs from April 1 to March 31
  const fyStart = new Date(startYear, 3, 1); // April 1
  const fyEnd = new Date(startYear + 1, 2, 31); // March 31

  if (rule.frequency === 'monthly') {
    // Generate 12 monthly deadlines
    for (let month = 0; month < 12; month++) {
      const periodDate = new Date(fyStart);
      periodDate.setMonth(periodDate.getMonth() + month);
      
      const dueDate = calculateDueDate(rule, periodDate);
      
      deadlines.push({
        periodKey: `${periodDate.getFullYear()}-${String(periodDate.getMonth() + 1).padStart(2, '0')}`,
        periodLabel: periodDate.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }),
        dueAt: dueDate
      });
    }
  } else if (rule.frequency === 'quarterly') {
    // Generate 4 quarterly deadlines
    const quarters = ['Q1', 'Q2', 'Q3', 'Q4'];
    for (let q = 0; q < 4; q++) {
      const periodDate = new Date(fyStart);
      periodDate.setMonth(periodDate.getMonth() + (q * 3));
      
      const dueDate = calculateDueDate(rule, periodDate);
      
      deadlines.push({
        periodKey: `${financialYear}-${quarters[q]}`,
        periodLabel: `${quarters[q]} FY ${financialYear}`,
        dueAt: dueDate
      });
    }
  } else if (rule.frequency === 'annual') {
    // Generate 1 annual deadline
    const dueDate = calculateDueDate(rule, fyEnd);
    
    deadlines.push({
      periodKey: financialYear,
      periodLabel: `FY ${financialYear}`,
      dueAt: dueDate
    });
  }

  return deadlines;
}

/**
 * Helper function: Calculate due date based on rule
 */
function calculateDueDate(rule, periodDate) {
  const dueDateRule = rule.dueDateRule;
  let dueDate = new Date(periodDate);

  switch (dueDateRule.basis) {
    case 'day_after_period_month':
      // e.g., 11th of next month for GSTR-1
      dueDate.setMonth(dueDate.getMonth() + 1);
      dueDate.setDate(dueDateRule.day || 11);
      break;

    case 'days_after_period_end':
      // e.g., 20 days after month end for GSTR-3B
      dueDate.setMonth(dueDate.getMonth() + 1);
      dueDate.setDate(0); // Last day of current month
      dueDate.setDate(dueDate.getDate() + (dueDateRule.day || 20));
      break;

    case 'day_of_month':
      // e.g., 15th of specific months (advance tax)
      dueDate.setDate(dueDateRule.day || 15);
      if (dueDateRule.month) {
        dueDate.setMonth(dueDateRule.month - 1);
      }
      break;

    case 'fixed_date':
      // e.g., July 31 for ITR filing
      dueDate = new Date(periodDate.getFullYear(), dueDateRule.month - 1, dueDateRule.day);
      break;

    default:
      // Default: end of period month + offset
      dueDate.setMonth(dueDate.getMonth() + 1);
      dueDate.setDate(0);
  }

  // Apply offset days
  if (dueDateRule.offsetDays) {
    dueDate.setDate(dueDate.getDate() + dueDateRule.offsetDays);
  }

  return dueDate;
}

function getCurrentFinancialYear() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  
  if (month >= 3) {
    return `${year}-${String(year + 1).slice(2)}`;
  } else {
    return `${year - 1}-${String(year).slice(2)}`;
  }
}

export default {
  getClients,
  getClient,
  createClient,
  updateClient,
  deleteClient
};
