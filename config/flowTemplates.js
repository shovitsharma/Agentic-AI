/**
 * Standardized WhatsApp Flow Templates across various industries.
 * These follow the WhatsApp Flows JSON Schema (Version 7.3).
 */

const flowTemplates = [
    // --- Healthcare & Wellness ---
    {
        id: 'healthcare_patient_triage',
        name: 'Patient Triage & Appointment',
        industry: 'Healthcare',
        description: 'Designed for Doctors and Clinics to categorize symptoms and book consultation slots.',
        categories: ['APPOINTMENT_BOOKING'],
        version: '7.3',
        data_api_version: '4.0',
        routing_model: {
            TRIAGE: ['BOOKING'],
            BOOKING: []
        },
        screens: [
            {
                id: 'TRIAGE',
                title: 'Quick Triage',
                terminal: false,
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextHeading', text: 'How are you feeling?' },
                        {
                            type: 'CheckboxGroup',
                            name: 'symptoms',
                            label: 'Select all that apply',
                            'data-source': [
                                { id: 'fever', title: 'Fever' },
                                { id: 'cough', title: 'Cold / Cough' },
                                { id: 'pain', title: 'Body Ache / Pain' },
                                { id: 'fatigue', title: 'Fatigue' }
                            ]
                        },
                        {
                            type: 'RadioButtonsGroup',
                            name: 'consultation_mode',
                            label: 'Preferred Consultation',
                            'data-source': [
                                { id: 'clinic', title: 'In-Clinic Visit' },
                                { id: 'video', title: 'Video Consultation' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Next: Select Slot',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'BOOKING' },
                                payload: { symptoms: '${form.symptoms}', mode: '${form.consultation_mode}' }
                            }
                        }
                    ]
                }
            },
            {
                id: 'BOOKING',
                title: 'Schedule Slot',
                terminal: true,
                data: {
                    symptoms: { type: 'string', '__example__': 'fever, cough' },
                    mode: { type: 'string', '__example__': 'clinic' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'DatePicker', name: 'date', label: 'Appointment Date', required: true },
                        { type: 'Footer', label: 'Confirm Booking', 'on-click-action': { name: 'complete', payload: { symptoms: '${data.symptoms}', mode: '${data.mode}', date: '${form.date}' } } }
                    ]
                }
            }
        ]
    },
    {
        id: 'wellness_service_selector',
        name: 'Wellness Service Selector',
        industry: 'Wellness (Salons/Gyms)',
        description: 'Tailored for Salons and Gyms to handle trainer selection and slot booking.',
        categories: ['APPOINTMENT_BOOKING'],
        version: '7.3',
        data_api_version: '4.0',
        routing_model: {
            SELECT_SERVICE: ['TIME_SLOT'],
            TIME_SLOT: []
        },
        screens: [
            {
                id: 'SELECT_SERVICE',
                title: 'Our Services',
                terminal: false,
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        {
                            type: 'Dropdown',
                            name: 'service',
                            label: 'Service Type',
                            'data-source': [
                                { id: 'hair', title: 'Hair Styling / Cut' },
                                { id: 'spa', title: 'Massage & Spa' },
                                { id: 'pt', title: 'Personal Training Session' }
                            ]
                        },
                        {
                            type: 'Dropdown',
                            name: 'staff',
                            label: 'Preferred Professional / Trainer',
                            'data-source': [
                                { id: 'any', title: 'No Preference' },
                                { id: 'alex', title: 'Alex (Senior Stylist)' },
                                { id: 'sarah', title: 'Sarah (Yoga Expert)' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Pick Time Slot',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'TIME_SLOT' },
                                payload: { service: '${form.service}', staff: '${form.staff}' }
                            }
                        }
                    ]
                }
            },
            {
                id: 'TIME_SLOT',
                title: 'Book Slot',
                terminal: true,
                data: {
                    service: { type: 'string', '__example__': 'hair' },
                    staff: { type: 'string', '__example__': 'alex' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'DatePicker', name: 'date', label: 'Booking Date', required: true },
                        { type: 'Footer', label: 'Complete Booking', 'on-click-action': { name: 'complete', payload: { service: '${data.service}', staff: '${data.staff}', date: '${form.date}' } } }
                    ]
                }
            }
        ]
    },

    {
        id: 'healthcare_hernia_intake',
        name: 'Hernia Intake & Consultation',
        industry: 'Healthcare',
        description: 'Designed for Hernia clinics and surgeons to capture hernia type, symptoms, onset, and book a consultation.',
        categories: ['APPOINTMENT_BOOKING'],
        version: '7.3',
        data_api_version: '4.0',
        routing_model: {
            WELCOME_SCREEN: ['SCREEN_SYMPTOMS'],
            SCREEN_SYMPTOMS: ['SCREEN_DURATION'],
            SCREEN_DURATION: ['SCREEN_HISTORY'],
            SCREEN_HISTORY: []
        },
        screens: [
            {
                id: 'WELCOME_SCREEN',
                title: 'Patient Assessment',
                terminal: false,
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextBody', text: 'Welcome to our Hernia Clinic. Please complete this brief assessment so our specialists can better understand your condition and provide the right care.' },
                        {
                            type: 'Footer',
                            label: 'Start Assessment',
                            'on-click-action': {
                                name: 'navigate',
                                next: { name: 'SCREEN_SYMPTOMS', type: 'screen' },
                                payload: {}
                            }
                        }
                    ]
                }
            },
            {
                id: 'SCREEN_SYMPTOMS',
                title: 'Hernia Details',
                terminal: false,
                data: {},
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        {
                            type: 'Dropdown',
                            name: 'hernia_location',
                            label: 'Where is the bulge located?',
                            'data-source': [
                                { id: 'inguinal', title: 'Inguinal (Groin)' },
                                { id: 'umbilical', title: 'Umbilical (Navel)' },
                                { id: 'femoral', title: 'Femoral (Upper Thigh)' },
                                { id: 'incisional', title: 'Incisional (Surgical Scar)' },
                                { id: 'hiatal', title: 'Hiatal (Chest/Belly)' },
                                { id: 'other', title: 'Other' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Next',
                            'on-click-action': {
                                name: 'navigate',
                                next: { name: 'SCREEN_DURATION', type: 'screen' },
                                payload: {
                                    hernia_location: '${form.hernia_location}'
                                }
                            }
                        }
                    ]
                }
            },
            {
                id: 'SCREEN_DURATION',
                title: 'Symptom Details',
                terminal: false,
                data: {
                    hernia_location: { type: 'string', '__example__': 'inguinal' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        {
                            type: 'Dropdown',
                            name: 'symptom_duration',
                            label: 'How long have you been experiencing these symptoms?',
                            'data-source': [
                                { id: 'less_than_1_week', title: 'Less than 1 week' },
                                { id: '1_to_4_weeks', title: '1 to 4 weeks' },
                                { id: '1_to_3_months', title: '1 to 3 months' },
                                { id: 'more_than_3_months', title: 'More than 3 months' }
                            ]
                        },
                        {
                            type: 'Dropdown',
                            name: 'symptoms',
                            label: 'What is your primary symptom?',
                            'data-source': [
                                { id: 'visible_bulge', title: 'Visible bulge' },
                                { id: 'pain', title: 'Pain / Discomfort' },
                                { id: 'swelling', title: 'Swelling' },
                                { id: 'nausea', title: 'Nausea / Vomiting' },
                                { id: 'burning', title: 'Burning sensation' },
                                { id: 'none', title: 'None of the above' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Next',
                            'on-click-action': {
                                name: 'navigate',
                                next: { name: 'SCREEN_HISTORY', type: 'screen' },
                                payload: {
                                    hernia_location: '${data.hernia_location}',
                                    symptom_duration: '${form.symptom_duration}',
                                    symptoms: '${form.symptoms}'
                                }
                            }
                        }
                    ]
                }
            },
            {
                id: 'SCREEN_HISTORY',
                title: 'Medical History',
                terminal: true,
                data: {
                    hernia_location: { type: 'string', '__example__': 'inguinal' },
                    symptom_duration: { type: 'string', '__example__': 'less_than_1_week' },
                    symptoms: { type: 'string', '__example__': 'visible_bulge' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        {
                            type: 'Dropdown',
                            name: 'prior_consultation',
                            label: 'Have you previously consulted a doctor for this issue?',
                            'data-source': [
                                { id: 'consulted_yes', title: 'Yes, I have consulted a doctor' },
                                { id: 'consulted_no', title: 'No, this is my first time' }
                            ]
                        },
                        {
                            type: 'RadioButtonsGroup',
                            name: 'resolves_lying_down',
                            label: 'Does the bulge go away when lying down?',
                            'data-source': [
                                { id: 'yes', title: 'Yes' },
                                { id: 'no', title: 'No' },
                                { id: 'not_sure', title: 'Not sure' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Submit',
                            'on-click-action': {
                                name: 'complete',
                                payload: {
                                    hernia_location: '${data.hernia_location}',
                                    symptom_duration: '${data.symptom_duration}',
                                    symptoms: '${data.symptoms}',
                                    prior_consultation: '${form.prior_consultation}',
                                    resolves_lying_down: '${form.resolves_lying_down}'
                                }
                            }
                        }
                    ]
                }
            }
        ]
    },

    // --- Real Estate & Construction ---
    {
        id: 'real_estate_inquiry',
        name: 'Property Inquiry & Site Visit',
        industry: 'Real Estate',
        description: 'Built for Real Estate Agents and Builders to capture project interest (e.g., 2BHK vs 3BHK) and schedule physical visits.',
        categories: ['APPOINTMENT_BOOKING'],
        version: '7.3',
        data_api_version: '4.0',
        routing_model: {
            PROJECT_INTEREST: ['VISIT'],
            VISIT: []
        },
        screens: [
            {
                id: 'PROJECT_INTEREST',
                title: 'Tell us your interest',
                terminal: false,
                data: {
                    projects: { 
                        type: 'array', 
                        items: {
                            type: 'object',
                            properties: {
                                id: { type: 'string' },
                                title: { type: 'string' }
                            }
                        },
                        '__example__': [{ id: 'p1', title: 'Example Project' }] 
                    },
                    unit_types: { 
                        type: 'array', 
                        items: {
                            type: 'object',
                            properties: {
                                id: { type: 'string' },
                                title: { type: 'string' }
                            }
                        },
                        '__example__': [{ id: 'u1', title: '2 BHK' }] 
                    }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        {
                            type: 'ChipsSelector',
                            name: 'config',
                            label: 'Apartment Configuration',
                            'data-source': '${data.unit_types}'
                        },
                        {
                            type: 'RadioButtonsGroup',
                            name: 'intent',
                            label: 'Looking for',
                            'data-source': [
                                { id: 'own', title: 'Own Use' },
                                { id: 'inv', title: 'Investment' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Next: Book Visit',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'VISIT' },
                                payload: { config: '${form.config}', intent: '${form.intent}' }
                            }
                        }
                    ]
                }
            },
            {
                id: 'VISIT',
                title: 'Schedule Visit',
                terminal: true,
                data: {
                    config: { type: 'string', '__example__': '2bhk' },
                    intent: { type: 'string', '__example__': 'own' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'DatePicker', name: 'date', label: 'Preferred Visit Date', required: true },
                        { type: 'Footer', label: 'Book Site Visit', 'on-click-action': { name: 'complete', payload: { config: '${data.config}', intent: '${data.intent}', date: '${form.date}' } } }
                    ]
                }
            }
        ]
    },

    // --- Retail & Commerce ---
    {
        id: 'retail_order_reservation',
        name: 'Quick Order & Reservation',
        industry: 'Retail',
        description: 'Aimed at Offline and Online Shops to manage inventory reservations and delivery preferences.',
        categories: ['ORDER_MANAGEMENT'],
        version: '7.3',
        data_api_version: '4.0',
        routing_model: {
            ORDER_ITEMS: ['ADDRESS'],
            ADDRESS: []
        },
        screens: [
            {
                id: 'ORDER_ITEMS',
                title: 'Quick Order',
                terminal: false,
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextArea', name: 'items', label: 'List your items', 'helper-text': 'Example: Milk 2pkts, Bread 1' },
                        {
                            type: 'RadioButtonsGroup',
                            name: 'fulfillment',
                            label: 'Delivery Preference',
                            'data-source': [
                                { id: 'pickup', title: 'Store Pickup' },
                                { id: 'delivery', title: 'Home Delivery' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Continue',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'ADDRESS' },
                                payload: { items: '${form.items}', fulfillment: '${form.fulfillment}' }
                            }
                        }
                    ]
                }
            },
            {
                id: 'ADDRESS',
                title: 'Address Details',
                terminal: true,
                data: {
                    items: { type: 'string', '__example__': 'Milk 2pkts' },
                    fulfillment: { type: 'string', '__example__': 'delivery' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextArea', name: 'addr', label: 'Complete Address / Location', 'helper-text': 'Only if Home Delivery selected' },
                        { type: 'Footer', label: 'Confirm Order', 'on-click-action': { name: 'complete', payload: { items: '${data.items}', fulfillment: '${data.fulfillment}', address: '${form.addr}' } } }
                    ]
                }
            }
        ]
    },

    // --- Professional & Business Services ---
    {
        id: 'b2b_lead_qualification',
        name: 'Lead Qualification & Demo Scheduler',
        industry: 'B2B & SaaS',
        description: 'Focused on B2B and SaaS companies to qualify business leads and schedule product demonstrations.',
        categories: ['CUSTOMER_SUPPORT'],
        version: '7.3',
        data_api_version: '4.0',
        routing_model: {
            BUSINESS_INFO: ['DEMO'],
            DEMO: []
        },
        screens: [
            {
                id: 'BUSINESS_INFO',
                title: 'Business Info',
                terminal: false,
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextInput', name: 'company', label: 'Company Name', required: true },
                        {
                            type: 'Dropdown',
                            name: 'size',
                            label: 'Team Size',
                            'data-source': [
                                { id: '1-10', title: '1-10 employees' },
                                { id: '10-50', title: '10-50 employees' },
                                { id: '50plus', title: '50+ employees' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Next: Schedule Demo',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'DEMO' },
                                payload: { company: '${form.company}', size: '${form.size}' }
                            }
                        }
                    ]
                }
            },
            {
                id: 'DEMO',
                title: 'Schedule Demo',
                terminal: true,
                data: {
                    company: { type: 'string', '__example__': 'Acme Corp' },
                    size: { type: 'string', '__example__': '10-50' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'DatePicker', name: 'date', label: 'Preferred Demo Date', required: true },
                        { type: 'Footer', label: 'Book Demo Slot', 'on-click-action': { name: 'complete', payload: { company: '${data.company}', size: '${data.size}', date: '${form.date}' } } }
                    ]
                }
            }
        ]
    },
    {
        id: 'education_enrollment',
        name: 'Course Enrollment',
        industry: 'Education',
        description: 'Dedicated to Education and Tutoring services for subject selection and class alerts.',
        categories: ['CUSTOMER_SUPPORT'],
        version: '7.3',
        data_api_version: '4.0',
        routing_model: {
            COURSE_DETAILS: ['CONTACT'],
            CONTACT: []
        },
        screens: [
            {
                id: 'COURSE_DETAILS',
                title: 'Enrollment',
                terminal: false,
                data: {
                    available_subjects: { 
                        type: 'array', 
                        items: {
                            type: 'object',
                            properties: {
                                id: { type: 'string' },
                                title: { type: 'string' }
                            }
                        },
                        '__example__': [{ id: 's1', title: 'Mathematics' }] 
                    }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        {
                            type: 'Dropdown',
                            name: 'subject',
                            label: 'Select Subject',
                            'data-source': '${data.available_subjects}'
                        },
                        {
                            type: 'OptIn',
                            name: 'alerts',
                            label: 'Receive class timing alerts',
                            'init-value': true
                        },
                        {
                            type: 'Footer',
                            label: 'Next: Contact Info',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'CONTACT' },
                                payload: { subject: '${form.subject}', alerts: '${form.alerts}' }
                            }
                        }
                    ]
                }
            },
            {
                id: 'CONTACT',
                title: 'Contact Information',
                terminal: true,
                data: {
                    subject: { type: 'string', '__example__': 'Mathematics' },
                    alerts: { type: 'boolean', '__example__': true }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextInput', name: 'parent_name', label: 'Parent / Guardian Name', required: true },
                        { type: 'Footer', label: 'Submit Enrollment', 'on-click-action': { name: 'complete', payload: { subject: '${data.subject}', alerts: '${data.alerts}', name: '${form.parent_name}' } } }
                    ]
                }
            }
        ]
    },

    // --- General Utility ---
    {
        id: 'general_feedback',
        name: 'Customer Feedback & NPS',
        industry: 'General Utility',
        description: 'A cross-industry flow for General Feedback and satisfaction surveys.',
        categories: ['CUSTOMER_SUPPORT'],
        version: '7.3',
        data_api_version: '4.0',
        routing_model: {
            RATING: ['COMMENTS'],
            COMMENTS: []
        },
        screens: [
            {
                id: 'RATING',
                title: 'How were we?',
                terminal: false,
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextHeading', text: 'Share your experience' },
                        {
                            type: 'RadioButtonsGroup',
                            name: 'rating',
                            label: 'Rating',
                            'data-source': [
                                { id: '5', title: '⭐⭐⭐⭐⭐ Excellent' },
                                { id: '4', title: '⭐⭐⭐⭐ Good' },
                                { id: '3', title: '⭐⭐⭐ Average' },
                                { id: '2', title: '⭐⭐ Poor' },
                                { id: '1', title: '⭐ Very Poor' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Next: Feedback',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'COMMENTS' },
                                payload: { rating: '${form.rating}' }
                            }
                        }
                    ]
                }
            },
            {
                id: 'COMMENTS',
                title: 'Feedback',
                terminal: true,
                data: {
                    rating: { type: 'string', '__example__': '5' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextArea', name: 'text', label: 'Additional Comments' },
                        { type: 'Footer', label: 'Submit', 'on-click-action': { name: 'complete', payload: { rating: '${data.rating}', feedback: '${form.text}' } } }
                    ]
                }
            }
        ]
    },

    // --- Student Enrollment ---
    {
        id: 'multistep_student_enrollment',
        name: 'Multistep Student Enrollment',
        industry: 'Education',
        description: 'Comprehensive multistep enrollment flow capturing student details, education, course selection, branch, batch preferences, and contact info.',
        categories: ['LEAD_GENERATION', 'CUSTOMER_SUPPORT'],
        version: '7.3',
        data_api_version: '4.0',
        routing_model: {
            PERSONAL_INFO: ['EDUCATION_INFO'],
            EDUCATION_INFO: ['COURSE_SELECTION'],
            COURSE_SELECTION: ['LOCATION_SELECTION'],
            LOCATION_SELECTION: ['BATCH_DETAILS'],
            BATCH_DETAILS: ['CONTACT_INFO'],
            CONTACT_INFO: ['THANK_YOU'],
            THANK_YOU: []
        },
        screens: [
            {
                id: 'PERSONAL_INFO',
                title: 'Personal Info',
                terminal: false,
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextInput', name: 'student_name', label: 'Student Name', required: true },
                        { type: 'TextInput', name: 'guardian_name', label: 'Guardian Name', required: true },
                        {
                            type: 'Footer',
                            label: 'Next',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'EDUCATION_INFO' },
                                payload: {
                                    student_name: '${form.student_name}',
                                    guardian_name: '${form.guardian_name}'
                                }
                            }
                        }
                    ]
                }
            },
            {
                id: 'EDUCATION_INFO',
                title: 'Education Details',
                terminal: false,
                data: {
                    student_name: { type: 'string', '__example__': 'John Doe' },
                    guardian_name: { type: 'string', '__example__': 'Jane Doe' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        {
                            type: 'Dropdown',
                            name: 'highest_education',
                            label: 'Highest Education',
                            required: true,
                            'data-source': [
                                { id: '10th', title: '10th Standard' },
                                { id: '12th', title: '12th Standard' },
                                { id: 'ug', title: 'Undergraduate' },
                                { id: 'pg', title: 'Postgraduate' }
                            ]
                        },
                        { type: 'TextInput', name: 'score', label: 'Percentile / CGPA', required: true },
                        {
                            type: 'Footer',
                            label: 'Next',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'COURSE_SELECTION' },
                                payload: {
                                    student_name: '${data.student_name}',
                                    guardian_name: '${data.guardian_name}',
                                    highest_education: '${form.highest_education}',
                                    score: '${form.score}'
                                }
                            }
                        }
                    ]
                }
            },
            {
                id: 'COURSE_SELECTION',
                title: 'Select Course',
                terminal: false,
                data: {
                    student_name: { type: 'string', '__example__': 'John Doe' },
                    guardian_name: { type: 'string', '__example__': 'Jane Doe' },
                    highest_education: { type: 'string', '__example__': '12th' },
                    score: { type: 'string', '__example__': '90%' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        {
                            type: 'Dropdown',
                            name: 'course',
                            label: 'Course of Interest',
                            required: true,
                            'data-source': [
                                { id: 'engineering', title: 'Engineering Coaching' },
                                { id: 'medical', title: 'Medical Coaching' },
                                { id: 'management', title: 'Management / MBA Prep' },
                                { id: 'civil_services', title: 'Civil Services' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Next',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'LOCATION_SELECTION' },
                                payload: {
                                    student_name: '${data.student_name}',
                                    guardian_name: '${data.guardian_name}',
                                    highest_education: '${data.highest_education}',
                                    score: '${data.score}',
                                    course: '${form.course}'
                                }
                            }
                        }
                    ]
                }
            },
            {
                id: 'LOCATION_SELECTION',
                title: 'Select Branch',
                terminal: false,
                data: {
                    student_name: { type: 'string', '__example__': 'John Doe' },
                    guardian_name: { type: 'string', '__example__': 'Jane Doe' },
                    highest_education: { type: 'string', '__example__': '12th' },
                    score: { type: 'string', '__example__': '90%' },
                    course: { type: 'string', '__example__': 'engineering' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        {
                            type: 'RadioButtonsGroup',
                            name: 'branch',
                            label: 'Preferred Location',
                            required: true,
                            'data-source': [
                                { id: 'delhi', title: 'New Delhi (HQ)' },
                                { id: 'mumbai', title: 'Mumbai Branch' },
                                { id: 'bangalore', title: 'Bangalore Branch' },
                                { id: 'online', title: 'Online / Remote' }
                            ]
                        },
                        {
                            type: 'Footer',
                            label: 'Next',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'BATCH_DETAILS' },
                                payload: {
                                    student_name: '${data.student_name}',
                                    guardian_name: '${data.guardian_name}',
                                    highest_education: '${data.highest_education}',
                                    score: '${data.score}',
                                    course: '${data.course}',
                                    branch: '${form.branch}'
                                }
                            }
                        }
                    ]
                }
            },
            {
                id: 'BATCH_DETAILS',
                title: 'Batch Details',
                terminal: false,
                data: {
                    student_name: { type: 'string', '__example__': 'John Doe' },
                    guardian_name: { type: 'string', '__example__': 'Jane Doe' },
                    highest_education: { type: 'string', '__example__': '12th' },
                    score: { type: 'string', '__example__': '90%' },
                    course: { type: 'string', '__example__': 'engineering' },
                    branch: { type: 'string', '__example__': 'delhi' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextBody', text: 'Please note: Seats are limited and allocated on a first-come, first-serve basis.' },
                        {
                            type: 'Dropdown',
                            name: 'batch',
                            label: 'Tentative Batch',
                            required: true,
                            'data-source': [
                                { id: 'morning_weekday', title: 'Morning (Weekday)' },
                                { id: 'evening_weekday', title: 'Evening (Weekday)' },
                                { id: 'weekend', title: 'Weekend Only' }
                            ]
                        },
                        { type: 'DatePicker', name: 'start_date', label: 'Preferred Start Date', required: true },
                        {
                            type: 'Footer',
                            label: 'Next',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'CONTACT_INFO' },
                                payload: {
                                    student_name: '${data.student_name}',
                                    guardian_name: '${data.guardian_name}',
                                    highest_education: '${data.highest_education}',
                                    score: '${data.score}',
                                    course: '${data.course}',
                                    branch: '${data.branch}',
                                    batch: '${form.batch}',
                                    start_date: '${form.start_date}'
                                }
                            }
                        }
                    ]
                }
            },
            {
                id: 'CONTACT_INFO',
                title: 'Contact Details',
                terminal: false,
                data: {
                    student_name: { type: 'string', '__example__': 'John Doe' },
                    guardian_name: { type: 'string', '__example__': 'Jane Doe' },
                    highest_education: { type: 'string', '__example__': '12th' },
                    score: { type: 'string', '__example__': '90%' },
                    course: { type: 'string', '__example__': 'engineering' },
                    branch: { type: 'string', '__example__': 'delhi' },
                    batch: { type: 'string', '__example__': 'morning_weekday' },
                    start_date: { type: 'string', '__example__': '1714521600000' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextInput', name: 'email', label: 'Email Address', required: true, 'input-type': 'email' },
                        { type: 'TextArea', name: 'address', label: 'Residential Address', required: true },
                        {
                            type: 'Footer',
                            label: 'Next',
                            'on-click-action': {
                                name: 'navigate',
                                next: { type: 'screen', name: 'THANK_YOU' },
                                payload: {
                                    student_name: '${data.student_name}',
                                    guardian_name: '${data.guardian_name}',
                                    highest_education: '${data.highest_education}',
                                    score: '${data.score}',
                                    course: '${data.course}',
                                    branch: '${data.branch}',
                                    batch: '${data.batch}',
                                    start_date: '${data.start_date}',
                                    email: '${form.email}',
                                    address: '${form.address}'
                                }
                            }
                        }
                    ]
                }
            },
            {
                id: 'THANK_YOU',
                title: 'Registration Summary',
                terminal: true,
                data: {
                    student_name: { type: 'string', '__example__': 'John Doe' },
                    guardian_name: { type: 'string', '__example__': 'Jane Doe' },
                    highest_education: { type: 'string', '__example__': '12th' },
                    score: { type: 'string', '__example__': '90%' },
                    course: { type: 'string', '__example__': 'engineering' },
                    branch: { type: 'string', '__example__': 'delhi' },
                    batch: { type: 'string', '__example__': 'morning_weekday' },
                    start_date: { type: 'string', '__example__': '1714521600000' },
                    email: { type: 'string', '__example__': 'john@example.com' },
                    address: { type: 'string', '__example__': '123 Main St' }
                },
                layout: {
                    type: 'SingleColumnLayout',
                    children: [
                        { type: 'TextHeading', text: 'Thank You!' },
                        { type: 'TextBody', text: 'We have collected your details. Please click submit to finalize your enrollment request.' },
                        {
                            type: 'Footer',
                            label: 'Submit Enrollment',
                            'on-click-action': {
                                name: 'complete',
                                payload: {
                                    student_name: '${data.student_name}',
                                    guardian_name: '${data.guardian_name}',
                                    highest_education: '${data.highest_education}',
                                    score: '${data.score}',
                                    course: '${data.course}',
                                    branch: '${data.branch}',
                                    batch: '${data.batch}',
                                    start_date: '${data.start_date}',
                                    email: '${data.email}',
                                    address: '${data.address}'
                                }
                            }
                        }
                    ]
                }
            }
        ]
    }
];

export default flowTemplates;
