import 'dotenv/config';
import dns from 'dns';
import express from 'express';
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';
import multer from 'multer';
dns.setServers(['8.8.8.8', '1.1.1.1']);

//app 
const app = express();
const port = process.env.PORT || 5000;

app.use(express.json());
app.use(cors({ origin: true, credentials: true }));

const authBaseUrl = (
  process.env.BETTER_AUTH_URL ??
  process.env.NEXT_PUBLIC_BETTER_AUTH_URL ??
  "http://localhost:3000"
).replace(/\/$/, "");

const serviceToken = process.env.FIXMATE_SERVICE_TOKEN ?? "";


const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 4 * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith("image/")) {
      return cb(new Error("Only image files are allowed"));
    }

    cb(null, true);
  },
});

const uploadServiceImage = (req, res, next) => {
  upload.single("image")(req, res, (error) => {
    if (error) {
      return res.status(400).send({
        success: false,
        message:
          error.code === "LIMIT_FILE_SIZE"
            ? "Image must be less than 5MB"
            : error.message || "Invalid image upload",
      });
    }

    next();
  });
};



const unauthorized = (res) =>
  res.status(401).send({ success: false, message: "Unauthorized" });

const forbidden = (res) =>
  res.status(403).send({ success: false, message: "Forbidden" });

async function readBetterAuthSession(req) {
  const cookie = req.headers.cookie;

  if (!cookie) return null;

  const response = await fetch(`${authBaseUrl}/api/auth/get-session`, {
    headers: { cookie },
    cache: "no-store",
  });

  if (!response.ok) return null;

  const session = await response.json().catch(() => null);

  if (!session?.user?.id) return null;

  return session;
}

export async function verifyToken(req, res, next) {
  try {
    const session = await readBetterAuthSession(req);

    if (!session) return unauthorized(res);

    const role = session.user.role;

    req.authUser = {
      id: String(session.user.id),
      role: role === "admin" || role === "technician" ? role : "customer",
      name: session.user.name ?? "",
      email: session.user.email ?? "",
    };

    next();
  } catch (error) {
    console.error("Failed to verify session:", error);
    return res
      .status(502)
      .send({ success: false, message: "Could not verify session" });
  }
}

function requireRole(role) {
  return (req, res, next) => {
    if (req.authUser?.role !== role) return forbidden(res);

    next();
  };
}

export const verifyCustomer = requireRole("customer");
export const verifyTechnician = requireRole("technician");
export const verifyAdmin = requireRole("admin");

export function verifyService(req, res, next) {
  const provided = req.get("x-fixmate-service-token") ?? "";

  if (!serviceToken || provided !== serviceToken) return unauthorized(res);

  next();
}

function ownIdentityQuery(req) {
  if (req.authUser?.role === "technician") {
    return { technicianId: req.authUser.id };
  }

  if (req.authUser?.role === "customer") {
    return { customerId: req.authUser.id };
  }

  return {};
}

const BOOKING_TRANSITIONS = {
  requested: ["accepted", "rejected", "cancelled"],
  accepted: ["in-progress", "cancelled"],
  "in-progress": ["completed", "cancelled"],
  completed: [],
  rejected: [],
  cancelled: [],
  paid: [],
};

function bookingTransitionError(currentStatus, nextStatus) {
  if (currentStatus === nextStatus) return null;

  const allowed = BOOKING_TRANSITIONS[currentStatus] ?? [];

  if (!allowed.includes(nextStatus)) {
    return `Cannot change booking status from "${currentStatus}" to "${nextStatus}"`;
  }

  return null;
}

const client = new MongoClient(
  `mongodb+srv://${process.env.DB_USER_NAME}:${process.env.DB_USER_PASSWORD}@cluster0.nutiwnu.mongodb.net/`
);

export async function connectToMongoDB() {
  try {
    await client.connect();

    console.log("You successfully connected to MongoDB!");

    return client;
  } catch (err) {
    console.error("Failed to connect to MongoDB:", err);
    throw err;
  }
}


const connectedClient = await connectToMongoDB();

const database = connectedClient.db("FixMate");

const users = database.collection("user");
const services = database.collection("services");
const bookings = database.collection("bookings");
const payments = database.collection("payments");
const subscriptionSettings = database.collection("subscriptionSettings");
const technicianSubscriptions = database.collection("technicianSubscriptions");

const FREE_SERVICE_LIMIT = 3;
const DEFAULT_SUBSCRIPTION_AMOUNT = 1000;
const SUBSCRIPTION_SETTINGS_KEY = "technician_subscription";

async function getSubscriptionSettings() {
  const stored = await subscriptionSettings.findOne({
    key: SUBSCRIPTION_SETTINGS_KEY,
  });

  return {
    freeLimit: FREE_SERVICE_LIMIT,
    amount: Number.isFinite(Number(stored?.amount)) && Number(stored?.amount) > 0
      ? Number(stored.amount)
      : DEFAULT_SUBSCRIPTION_AMOUNT,
  };
}




app.get('/', (req, res) => {
  res.send('FixMate Server is running!');
});



app.get('/users', verifyAdmin, async (req, res) => {
  try {
    const result = await users.find({}).toArray();
    res.send(result);
  } catch (error) {
    console.error("Failed to fetch users:", error);
    res.status(500).send({
      success: false,
      message: "Failed to fetch users",
    });
  }
});

app.post('/users', verifyAdmin, async (req, res) => {
  try {
    const user = req.body;

    if (!user || typeof user !== 'object' || Array.isArray(user)) {
      return res.status(400).send({
        success: false,
        message: "Invalid user data",
      });
    }

    const newUser = {
      ...user,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await users.insertOne(newUser);

    res.status(201).send({
      success: true,
      message: "User added successfully",
      insertedId: result.insertedId,
    });
  } catch (error) {
    console.error("Failed to add user:", error);
    res.status(500).send({
      success: false,
      message: "Failed to add user",
    });
  }
});


// Uploads a profile photo to ImgBB and returns the hosted URL. The URL is
// stored on the Better Auth user record by the client's update-user call.
app.post('/profile-image', verifyToken, uploadServiceImage, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).send({
        success: false,
        message: "Image is required",
      });
    }

    const imgbbKey = process.env.IMGBB_API_KEY;

    if (!imgbbKey) {
      return res.status(500).send({
        success: false,
        message: "ImgBB is not configured on the server",
      });
    }

    const formData = new FormData();

    formData.append(
      "image",
      req.file.buffer.toString("base64")
    );

    const imageResponse = await fetch(
      `https://api.imgbb.com/1/upload?key=${imgbbKey}`,
      {
        method: "POST",
        body: formData,
      }
    );

    const imageResult = await imageResponse.json();

    if (!imageResult.success) {
      const message =
        imageResult?.error?.message ??
        (typeof imageResult?.error === "string"
          ? imageResult.error
          : null) ??
        "Failed to upload image";

      return res.status(500).send({
        success: false,
        message,
      });
    }

    res.status(200).send({
      success: true,
      imageUrl: imageResult.data.url,
    });
  } catch (error) {
    console.error("Failed to upload profile image:", error);

    res.status(500).send({
      success: false,
      message: "Failed to upload profile image",
    });
  }
});



// ============================================================
// TECHNICIAN SERVICE SUBSCRIPTION
// Free submissions are counted in the services collection. An active
// subscription is a one-time unlock granted by an admin after payment.
// ============================================================

app.get('/subscription/settings', async (req, res) => {
  try {
    res.status(200).send(await getSubscriptionSettings());
  } catch (error) {
    console.error("Failed to load subscription settings:", error);
    res.status(500).send({
      success: false,
      message: "Failed to load subscription settings",
    });
  }
});


app.patch('/subscription/settings', verifyAdmin, async (req, res) => {
  try {
    const { amount } = req.body || {};
    const numericAmount = Number(amount);

    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).send({
        success: false,
        message: "Subscription amount must be greater than 0",
      });
    }

    await subscriptionSettings.updateOne(
      { key: SUBSCRIPTION_SETTINGS_KEY },
      {
        $set: {
          key: SUBSCRIPTION_SETTINGS_KEY,
          amount: numericAmount,
          freeLimit: FREE_SERVICE_LIMIT,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );

    res.status(200).send({
      success: true,
      ...(await getSubscriptionSettings()),
    });
  } catch (error) {
    console.error("Failed to save subscription settings:", error);
    res.status(500).send({
      success: false,
      message: "Failed to save subscription settings",
    });
  }
});


app.get('/subscription/status', async (req, res) => {
  try {
    const technicianId = req.query.technicianId;

    if (typeof technicianId !== "string" || !technicianId) {
      return res.status(400).send({
        success: false,
        message: "Technician identity is required",
      });
    }

    const [settings, serviceCount, subscription] = await Promise.all([
      getSubscriptionSettings(),
      services.countDocuments({ technicianId }),
      technicianSubscriptions.findOne({ technicianId }),
    ]);

    res.status(200).send({
      ...settings,
      serviceCount,
      remaining: Math.max(settings.freeLimit - serviceCount, 0),
      isSubscribed: subscription?.status === "active",
      subscription: subscription ?? { status: "inactive" },
    });
  } catch (error) {
    console.error("Failed to load subscription status:", error);
    res.status(500).send({
      success: false,
      message: "Failed to load subscription status",
    });
  }
});


app.get('/subscription/technicians', verifyAdmin, async (req, res) => {
  try {
    const settings = await getSubscriptionSettings();

    const technicianUsers = await users
      .find(
        { role: "technician" },
        { projection: { name: 1, email: 1, role: 1, banned: 1 } }
      )
      .toArray();

    const technicianIds = technicianUsers.map((user) => user._id.toString());

    const [countRows, subscriptions] = await Promise.all([
      technicianIds.length
        ? services
          .aggregate([
            { $match: { technicianId: { $in: technicianIds } } },
            { $group: { _id: "$technicianId", count: { $sum: 1 } } },
          ])
          .toArray()
        : Promise.resolve([]),
      technicianIds.length
        ? technicianSubscriptions
          .find({ technicianId: { $in: technicianIds } })
          .toArray()
        : Promise.resolve([]),
    ]);

    const countById = new Map(
      countRows.map((row) => [row._id, row.count])
    );
    const subscriptionById = new Map(
      subscriptions.map((item) => [item.technicianId, item])
    );

    const technicians = technicianUsers.map((user) => {
      const id = user._id.toString();
      const subscription = subscriptionById.get(id);

      return {
        id,
        name: user.name ?? "",
        email: user.email ?? "",
        banned: Boolean(user.banned),
        serviceCount: countById.get(id) ?? 0,
        isSubscribed: subscription?.status === "active",
        subscription: subscription ?? { status: "inactive" },
      };
    });

    res.status(200).send({
      ...settings,
      technicians,
    });
  } catch (error) {
    console.error("Failed to load technician subscriptions:", error);
    res.status(500).send({
      success: false,
      message: "Failed to load technician subscriptions",
    });
  }
});


app.patch('/subscription/:technicianId', verifyAdmin, async (req, res) => {
  try {
    const { technicianId } = req.params;
    const { status, activatedBy, notes } = req.body || {};

    if (!ObjectId.isValid(technicianId)) {
      return res.status(400).send({
        success: false,
        message: "Invalid technician ID",
      });
    }

    if (status !== "active" && status !== "inactive") {
      return res.status(400).send({
        success: false,
        message: "Status must be active or inactive",
      });
    }

    const settings = await getSubscriptionSettings();
    const existing = await technicianSubscriptions.findOne({ technicianId });

    await technicianSubscriptions.updateOne(
      { technicianId },
      {
        $set: {
          technicianId,
          status,
          amount: existing?.amount ?? settings.amount,
          activatedBy: typeof activatedBy === "string" ? activatedBy : null,
          activatedAt:
            status === "active"
              ? existing?.activatedAt ?? new Date()
              : null,
          notes: typeof notes === "string" ? notes.slice(0, 300) : "",
          stripeSessionId:
            status === "inactive"
              ? null
              : existing?.stripeSessionId ?? null,
          stripePaymentIntentId:
            status === "inactive"
              ? null
              : existing?.stripePaymentIntentId ?? null,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );

    res.status(200).send({
      success: true,
      message:
        status === "active"
          ? "Subscription activated"
          : "Subscription revoked",
    });
  } catch (error) {
    console.error("Failed to update technician subscription:", error);
    res.status(500).send({
      success: false,
      message: "Failed to update technician subscription",
    });
  }
});


// Stripe subscription fulfillment. Idempotent so the success page and webhook
// can both call it without activating twice or recording a duplicate payment.
async function fulfillSubscriptionPayment(req, res, technicianId) {
  try {
    const { stripeSessionId, stripePaymentIntentId, amount } = req.body || {};

    if (!ObjectId.isValid(technicianId)) {
      return res.status(400).send({
        success: false,
        message: "Invalid technician ID",
      });
    }

    const settings = await getSubscriptionSettings();
    const paidAmount = Number(amount) > 0 ? Number(amount) : settings.amount;
    const existing = await technicianSubscriptions.findOne({ technicianId });

    if (
      existing?.status === "active" &&
      existing.stripeSessionId &&
      stripeSessionId &&
      existing.stripeSessionId !== stripeSessionId
    ) {
      return res.status(409).send({
        success: false,
        message: "Subscription is already active",
      });
    }

    const duplicatePayment = stripeSessionId
      ? await payments.findOne({ subscriptionSessionId: stripeSessionId })
      : null;

    if (!duplicatePayment) {
      const technicianUser = await users.findOne(
        { _id: new ObjectId(technicianId) },
        { projection: { name: 1, email: 1 } }
      );

      await payments.insertOne({
        type: "subscription",
        subscription: true,
        technicianId,
        technicianName: technicianUser?.name ?? "",
        technicianEmail: technicianUser?.email ?? "",
        serviceId: null,
        serviceTitle: "Technician subscription",
        amount: paidAmount,
        status: "paid",
        method: "stripe",
        paymentReference: stripeSessionId ?? null,
        stripeSessionId: stripeSessionId ?? null,
        stripePaymentIntentId: stripePaymentIntentId ?? null,
        subscriptionSessionId: stripeSessionId ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    await technicianSubscriptions.updateOne(
      { technicianId },
      {
        $set: {
          technicianId,
          status: "active",
          amount: paidAmount,
          activatedBy: "stripe",
          activatedAt: existing?.activatedAt ?? new Date(),
          notes: "Paid via Stripe",
          stripeSessionId:
            stripeSessionId ?? existing?.stripeSessionId ?? null,
          stripePaymentIntentId:
            stripePaymentIntentId ??
            existing?.stripePaymentIntentId ??
            null,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );

    res.status(200).send({
      success: true,
      message: "Subscription activated",
    });
  } catch (error) {
    console.error("Failed to fulfill subscription payment:", error);
    res.status(500).send({
      success: false,
      message: "Failed to activate subscription",
    });
  }
}

app.post('/subscription/pay', verifyTechnician, (req, res) =>
  fulfillSubscriptionPayment(req, res, req.authUser.id)
);

app.post('/internal/subscription/pay', verifyService, (req, res) =>
  fulfillSubscriptionPayment(req, res, req.body?.technicianId)
);



app.get('/services', async (req, res) => {
  try {
    const query = {};

    if (
      typeof req.query.technicianId === "string" &&
      req.query.technicianId
    ) {
      query.technicianId = req.query.technicianId;
    }

    if (
      typeof req.query.approvalStatus === "string" &&
      req.query.approvalStatus
    ) {
      query.approvalStatus = req.query.approvalStatus;
    }

    const result = await services
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).send(result);
  } catch (error) {
    console.error("Failed to fetch services:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch services",
    });
  }
});



app.get('/services/approved', async (req, res) => {
  try {
    const result = await services
      .find({
        approvalStatus: "approved",
        availability: "available",
      })
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).send(result);
  } catch (error) {
    console.error(
      "Failed to fetch approved services:",
      error
    );

    res.status(500).send({
      success: false,
      message: "Failed to fetch approved services",
    });
  }
});




app.get('/services/:id', async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid service ID",
      });
    }

    const service = await services.findOne({
      _id: new ObjectId(id),
      approvalStatus: "approved",
      availability: "available",
    });

    if (!service) {
      return res.status(404).send({
        success: false,
        message: "Service not found",
      });
    }

    res.status(200).send(service);
  } catch (error) {
    console.error("Failed to fetch service details:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch service details",
    });
  }
});




app.patch('/services/:id/approve', verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid service ID",
      });
    }

    const result = await services.updateOne(
      {
        _id: new ObjectId(id),
      },
      {
        $set: {
          approvalStatus: "approved",
          updatedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).send({
        success: false,
        message: "Service not found",
      });
    }

    res.status(200).send({
      success: true,
      message: "Service approved successfully",
    });
  } catch (error) {
    console.error(
      "Failed to approve service:",
      error
    );

    res.status(500).send({
      success: false,
      message: "Failed to approve service",
    });
  }
});



app.patch('/services/:id/reject', verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid service ID",
      });
    }

    const result = await services.updateOne(
      {
        _id: new ObjectId(id),
      },
      {
        $set: {
          approvalStatus: "rejected",
          updatedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).send({
        success: false,
        message: "Service not found",
      });
    }

    res.status(200).send({
      success: true,
      message: "Service rejected successfully",
    });
  } catch (error) {
    console.error(
      "Failed to reject service:",
      error
    );

    res.status(500).send({
      success: false,
      message: "Failed to reject service",
    });
  }
});


// A technician can only change availability on their own approved services.
app.patch('/services/:id/availability', verifyTechnician, async (req, res) => {
  try {
    const { id } = req.params;
    const { availability } = req.body || {};
    const technicianId = req.authUser.id;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid service ID",
      });
    }

    if (typeof technicianId !== "string" || !technicianId) {
      return res.status(401).send({
        success: false,
        message: "Technician identity is required",
      });
    }

    if (
      availability !== "available" &&
      availability !== "unavailable"
    ) {
      return res.status(400).send({
        success: false,
        message: "Availability must be available or unavailable",
      });
    }

    const query = {
      _id: new ObjectId(id),
      approvalStatus: "approved",
      technicianId,
    };

    const result = await services.updateOne(query, {
      $set: {
        availability,
        updatedAt: new Date(),
      },
    });

    if (result.matchedCount === 0) {
      return res.status(404).send({
        success: false,
        message: "Approved service not found",
      });
    }

    res.status(200).send({
      success: true,
      message: `Service marked ${availability}`,
    });
  } catch (error) {
    console.error(
      "Failed to update service availability:",
      error
    );

    res.status(500).send({
      success: false,
      message: "Failed to update service availability",
    });
  }
});




app.post('/services', verifyTechnician, uploadServiceImage, async (req, res) => {
  try {
    const service = req.body;



    if (
      !service.title ||
      !service.category ||
      !service.description ||
      !service.serviceArea ||
      !service.price
    ) {
      return res.status(400).send({
        success: false,
        message: "Required service information is missing",
      });
    }

    const technicianId = req.authUser.id;

    // ===============================
    // Enforce the free service limit BEFORE uploading the image to ImgBB
    // ===============================

    const [settings, serviceCount, subscription] = await Promise.all([
      getSubscriptionSettings(),
      services.countDocuments({ technicianId }),
      technicianSubscriptions.findOne({ technicianId }),
    ]);

    if (
      serviceCount >= settings.freeLimit &&
      subscription?.status !== "active"
    ) {
      return res.status(403).send({
        success: false,
        code: "SUBSCRIPTION_REQUIRED",
        message: `You have used all ${settings.freeLimit} free services. Pay ৳${settings.amount} to the admin to unlock unlimited services.`,
        amount: settings.amount,
        serviceCount,
        freeLimit: settings.freeLimit,
      });
    }

    // ===============================
    // Check image
    // ===============================

    if (!req.file) {
      return res.status(400).send({
        success: false,
        message: "Service image is required",
      });
    }

    // ===============================
    // ImgBB API Key
    // ===============================

    const imgbbKey = process.env.IMGBB_API_KEY;

    if (!imgbbKey) {
      return res.status(500).send({
        success: false,
        message: "ImgBB is not configured on the server",
      });
    }

    // ===============================
    // Upload Image to ImgBB
    // ===============================

    const formData = new FormData();

    formData.append(
      "image",
      req.file.buffer.toString("base64")
    );

    const imageResponse = await fetch(
      `https://api.imgbb.com/1/upload?key=${imgbbKey}`,
      {
        method: "POST",
        body: formData,
      }
    );

    const imageResult =
      await imageResponse.json();

    if (!imageResult.success) {
      console.error(
        "ImgBB Error:",
        imageResult
      );

      const imgbbMessage =
        imageResult?.error?.message ??
        (typeof imageResult?.error === "string"
          ? imageResult.error
          : null) ??
        "Failed to upload image to ImgBB";

      return res.status(500).send({
        success: false,
        message: imgbbMessage,
      });
    }

    // ===============================
    // ImgBB URL
    // ===============================

    const imageUrl =
      imageResult.data.url;

    // ===============================
    // Create Service
    // ===============================

    const newService = {
      title: service.title,
      category: service.category,
      description: service.description,

      image: imageUrl,

      serviceMode:
        service.serviceMode ||
        "Home Service",

      serviceArea:
        service.serviceArea,

      price:
        Number(service.price),

      availability:
        service.availability ||
        "available",

      technicianId,


      technicianName:
        req.authUser.name ||
        service.technicianName ||
        "",

      technicianEmail:
        req.authUser.email ||
        service.technicianEmail ||
        "",

      // Important:
      // Every new service starts as pending
      approvalStatus: "pending",

      createdAt: new Date(),
      updatedAt: new Date(),
    };

    // ===============================
    // Save Service
    // ===============================

    const result =
      await services.insertOne(
        newService
      );

    // ===============================
    // Response
    // ===============================

    res.status(201).send({
      success: true,
      message:
        "Service added successfully",

      service: {
        _id: result.insertedId,
        ...newService,
      },
    });

  } catch (error) {
    console.error(
      "Failed to add service:",
      error
    );

    res.status(500).send({
      success: false,
      message:
        "Failed to add service",
    });
  }
});


// ==================== BOOKING ROUTES ====================

 app.get('/bookings', verifyToken, async (req, res) => {
  try {
    const query = ownIdentityQuery(req);

    if (typeof req.query.status === 'string' && req.query.status) {
      query.status = req.query.status;
    }

    const result = await bookings
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).send(result);
  } catch (error) {
    console.error("Failed to fetch bookings:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch bookings",
    });
  }
});


app.get('/bookings/:id', verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const query = {
      _id: new ObjectId(id),
      ...ownIdentityQuery(req),
    };

    const booking = await bookings.findOne(query);

    if (!booking) {
      return res.status(404).send({
        success: false,
        message: "Booking not found",
      });
    }

    res.status(200).send(booking);
  } catch (error) {
    console.error("Failed to fetch booking:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch booking",
    });
  }
});


app.post('/bookings', verifyCustomer, async (req, res) => {
  try {
    const booking = req.body;

    if (
      !booking ||
      typeof booking !== 'object' ||
      Array.isArray(booking)
    ) {
      return res.status(400).send({
        success: false,
        message: "Invalid booking data",
      });
    }

    const {
      serviceId,
      technicianId,
      customerName,
      customerEmail,
    } = booking;
    const customerId = req.authUser.id;

    // ==========================
    // REQUIRED FIELDS
    // ==========================

    if (!serviceId || !technicianId || !customerId) {
      return res.status(400).send({
        success: false,
        message: "Service, technician and customer information are required",
      });
    }

    // ==========================
    // CHECK CUSTOMER
    // ==========================

    const customer = await users.findOne({
      _id: ObjectId.isValid(customerId)
        ? new ObjectId(customerId)
        : customerId,
    });

    if (!customer) {
      return res.status(404).send({
        success: false,
        message: "Customer not found",
      });
    }

    // Only customers can create repair requests
    if (customer.role !== "customer") {
      return res.status(403).send({
        success: false,
        message: "Only customers can create repair requests",
      });
    }

    // ==========================
    // CHECK SERVICE
    // ==========================

    const service = await services.findOne({
      _id: ObjectId.isValid(serviceId)
        ? new ObjectId(serviceId)
        : serviceId,
    });

    if (!service) {
      return res.status(404).send({
        success: false,
        message: "Service not found",
      });
    }

    // ==========================
    // PREVENT TECHNICIAN
    // FROM REQUESTING OWN SERVICE
    // ==========================

    if (String(service.technicianId) === String(customerId)) {
      return res.status(403).send({
        success: false,
        message: "You cannot request your own service",
      });
    }

    // ==========================
    // VERIFY SERVICE TECHNICIAN
    // ==========================

    if (
      technicianId &&
      String(service.technicianId) !== String(technicianId)
    ) {
      return res.status(400).send({
        success: false,
        message: "Invalid technician for this service",
      });
    }

    // ==========================
    // CHECK ACTIVE BOOKING
    // ==========================

    const activeStatuses = [
      "requested",
      "accepted",
      "in-progress",
    ];

    const existingBooking = await bookings.findOne({
      serviceId,
      customerId,
      status: {
        $in: activeStatuses,
      },
    });

    if (existingBooking) {
      return res.status(409).send({
        success: false,
        message: "You already have an active request for this service",
        bookingId: existingBooking._id,
        status: existingBooking.status,
      });
    }

    // ==========================
    // CREATE BOOKING
    // ==========================

    const newBooking = {
      ...booking,

      // Use verified customer information
      customerId: String(customer._id),
      customerName: customer.name || customerName || "",
      customerEmail: customer.email || customerEmail || "",

      // Use the service's actual technician
      technicianId: String(service.technicianId),

      // New request always starts as requested
      status: "requested",

      // Payment fields
      finalAmount: null,
      paymentStatus: "unpaid",

      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await bookings.insertOne(newBooking);

    res.status(201).send({
      success: true,
      message: "Repair request submitted successfully",
      insertedId: result.insertedId,
    });
  } catch (error) {
    console.error("Failed to add booking:", error);

    res.status(500).send({
      success: false,
      message: "Failed to add booking",
    });
  }
});


// Record a customer payment for a completed, unpaid booking. Registered before
// the generic /bookings/:id/:action route so "pay" is not rejected as an
// invalid action. Safe to call twice (Stripe success page + webhook) via 409.
async function recordBookingPayment(req, res, customerId) {
  try {
    const { id } = req.params;
    const {
      method,
      paymentReference,
      stripeSessionId,
      stripePaymentIntentId,
    } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid booking ID",
      });
    }

    if (typeof customerId !== "string" || !customerId) {
      return res.status(400).send({
        success: false,
        message: "Customer identity is required",
      });
    }

    const booking = await bookings.findOne({ _id: new ObjectId(id) });

    if (!booking) {
      return res.status(404).send({
        success: false,
        message: "Booking not found",
      });
    }

    if (String(booking.customerId) !== customerId) {
      return res.status(403).send({
        success: false,
        message: "You do not have permission to pay for this booking",
      });
    }

    // Already paid — the Stripe webhook or success page handled it first.
    if (booking.status === "paid" || booking.paymentStatus === "paid") {
      return res.status(409).send({
        success: false,
        message: "Payment has already been recorded",
      });
    }

    if (booking.status !== "completed" || booking.paymentStatus === "paid") {
      return res.status(409).send({
        success: false,
        message: "Only a completed, unpaid booking can be paid",
      });
    }

    const amount =
      Number(booking.finalAmount) > 0
        ? Number(booking.finalAmount)
        : Number(booking.servicePrice);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).send({
        success: false,
        message: "This booking has an invalid payment amount",
      });
    }

    const paymentMethod =
      method === "stripe" || stripeSessionId ? "stripe" : "manual";
    const reference =
      typeof paymentReference === "string"
        ? paymentReference.trim().slice(0, 100)
        : "";

    const duplicatePayment = stripeSessionId
      ? await payments.findOne({ stripeSessionId })
      : null;

    if (!duplicatePayment) {
      await payments.insertOne({
        type: "booking",
        bookingId: String(booking._id),
        serviceId: booking.serviceId ?? null,
        serviceTitle: booking.serviceTitle ?? "",
        customerId,
        customerName: booking.customerName ?? "",
        customerEmail: booking.customerEmail ?? "",
        technicianId: booking.technicianId ?? null,
        technicianName: booking.technicianName ?? "",
        amount,
        status: "paid",
        method: paymentMethod,
        paymentReference: reference || null,
        stripeSessionId: stripeSessionId ?? null,
        stripePaymentIntentId: stripePaymentIntentId ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    await bookings.updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          status: "paid",
          paymentStatus: "paid",
          finalAmount: amount,
          paymentMethod,
          paymentReference: reference || null,
          stripeSessionId: stripeSessionId ?? booking.stripeSessionId ?? null,
          stripePaymentIntentId:
            stripePaymentIntentId ?? booking.stripePaymentIntentId ?? null,
          updatedAt: new Date(),
        },
      }
    );

    res.status(200).send({
      success: true,
      message: "Payment recorded successfully",
      status: "paid",
      finalAmount: amount,
      paymentStatus: "paid",
    });
  } catch (error) {
    console.error("Failed to record booking payment:", error);

    res.status(500).send({
      success: false,
      message: "Failed to record payment",
    });
  }
}

app.patch('/bookings/:id/pay', verifyCustomer, (req, res) =>
  recordBookingPayment(req, res, req.authUser.id)
);

app.patch('/internal/bookings/:id/pay', verifyService, (req, res) =>
  recordBookingPayment(req, res, req.body?.customerId)
);


app.patch('/bookings/:id/:action', verifyTechnician, async (req, res) => {
  try {
    const { id, action } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid booking ID",
      });
    }

    if (!['accept', 'reject', 'start', 'complete'].includes(action)) {
      return res.status(400).send({
        success: false,
        message: "Invalid booking action",
      });
    }

    const booking = await bookings.findOne({
      _id: new ObjectId(id),
    });

    if (!booking) {
      return res.status(404).send({
        success: false,
        message: "Booking not found",
      });
    }

    // Technician identity comes from the verified session, never the body.
    const technicianId = req.authUser.id;

    if (booking.technicianId !== technicianId) {
      return res.status(403).send({
        success: false,
        message: "You do not have permission to update this booking",
      });
    }

    const currentStatus = booking.status || 'requested';

    if (['cancelled', 'paid'].includes(currentStatus)) {
      return res.status(409).send({
        success: false,
        message: "This booking can no longer be updated",
      });
    }

    let nextStatus;
    let requiredStatus;
    let successMessage;

    // ==========================
    // ACCEPT
    // requested → accepted
    // ==========================
    if (action === 'accept') {
      requiredStatus = 'requested';
      nextStatus = 'accepted';
      successMessage = 'Booking accepted successfully';
    }

    // ==========================
    // REJECT
    // requested → rejected
    // ==========================
    if (action === 'reject') {
      requiredStatus = 'requested';
      nextStatus = 'rejected';
      successMessage = 'Booking rejected successfully';
    }

    // ==========================
    // START
    // accepted → in-progress
    // ==========================
    if (action === 'start') {
      requiredStatus = 'accepted';
      nextStatus = 'in-progress';
      successMessage = 'Repair work started successfully';
    }

    // ==========================
    // COMPLETE
    // in-progress → completed
    // ==========================
    if (action === 'complete') {
      requiredStatus = 'in-progress';
      nextStatus = 'completed';
      successMessage = 'Repair completed successfully';
    }

    // Prevent invalid status transition
    if (currentStatus !== requiredStatus) {
      return res.status(409).send({
        success: false,
        message:
          `Cannot change booking status from "${currentStatus}" to "${nextStatus}"`,
      });
    }

    // ==========================
    // COMPLETE REPAIR
    // ==========================
    if (action === 'complete') {
      const finalAmount = Number(req.body?.finalAmount);

      if (
        req.body?.finalAmount === undefined ||
        req.body?.finalAmount === null ||
        req.body?.finalAmount === ""
      ) {
        return res.status(400).send({
          success: false,
          message: "Final repair amount is required",
        });
      }

      if (!Number.isFinite(finalAmount) || finalAmount < 0) {
        return res.status(400).send({
          success: false,
          message: "Final repair amount must be a valid positive number",
        });
      }

      const result = await bookings.updateOne(
        {
          _id: new ObjectId(id),
        },
        {
          $set: {
            status: "completed",
            finalAmount,
            paymentStatus: "unpaid",
            updatedAt: new Date(),
          },
        }
      );

      if (result.matchedCount === 0) {
        return res.status(404).send({
          success: false,
          message: "Booking not found",
        });
      }

      return res.status(200).send({
        success: true,
        message: "Repair completed successfully",
        status: "completed",
        finalAmount,
        paymentStatus: "unpaid",
      });
    }

    // ==========================
    // ACCEPT / REJECT / START
    // ==========================
    const result = await bookings.updateOne(
      {
        _id: new ObjectId(id),
      },
      {
        $set: {
          status: nextStatus,
          updatedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).send({
        success: false,
        message: "Booking not found",
      });
    }

    res.status(200).send({
      success: true,
      message: successMessage,
      status: nextStatus,
    });
  } catch (error) {
    console.error("Failed to update booking:", error);

    res.status(500).send({
      success: false,
      message: "Failed to update booking",
    });
  }
});



app.get('/payments', verifyToken, async (req, res) => {
  try {
    const query = ownIdentityQuery(req);

    const result = await payments.find(query).toArray();
    res.send(result);
  } catch (error) {
    console.error("Failed to fetch payments:", error);
    res.status(500).send({
      success: false,
      message: "Failed to fetch payments",
    });
  }
});

app.post('/payments', verifyAdmin, async (req, res) => {
  try {
    const payment = req.body;

    if (!payment || typeof payment !== 'object' || Array.isArray(payment)) {
      return res.status(400).send({
        success: false,
        message: "Invalid payment data",
      });
    }

    const newPayment = {
      ...payment,
      status: payment.status || "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await payments.insertOne(newPayment);

    res.status(201).send({
      success: true,
      message: "Payment added successfully",
      insertedId: result.insertedId,
    });
  } catch (error) {
    console.error("Failed to add payment:", error);
    res.status(500).send({
      success: false,
      message: "Failed to add payment",
    });
  }
});



// ============================================================
// ADMIN MANAGEMENT APIs
// ============================================================


// ==================== ADMIN - USERS ====================

// Get all users
app.get('/admin/users', verifyAdmin, async (req, res) => {
  try {
    const result = await users
      .find({})
      .project({
        name: 1,
        email: 1,
        role: 1,
        phone: 1,
        area: 1,
        banned: 1,
        createdAt: 1,
      })
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).send(result);
  } catch (error) {
    console.error("Failed to fetch admin users:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch users",
    });
  }
});


// Update user role
app.patch('/admin/users/:id/role', verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { role } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid user ID",
      });
    }

    if (!['customer', 'technician', 'admin'].includes(role)) {
      return res.status(400).send({
        success: false,
        message: "Invalid role",
      });
    }

    const result = await users.updateOne(
      {
        _id: new ObjectId(id),
      },
      {
        $set: {
          role,
          updatedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).send({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).send({
      success: true,
      message: "User role updated successfully",
    });
  } catch (error) {
    console.error("Failed to update user role:", error);

    res.status(500).send({
      success: false,
      message: "Failed to update user role",
    });
  }
});


// Ban / unban user
app.patch('/admin/users/:id/ban', verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { banned } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid user ID",
      });
    }

    if (typeof banned !== "boolean") {
      return res.status(400).send({
        success: false,
        message: "Banned must be true or false",
      });
    }

    const result = await users.updateOne(
      {
        _id: new ObjectId(id),
      },
      {
        $set: {
          banned,
          updatedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).send({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).send({
      success: true,
      message: banned
        ? "User banned successfully"
        : "User unbanned successfully",
    });
  } catch (error) {
    console.error("Failed to update ban status:", error);

    res.status(500).send({
      success: false,
      message: "Failed to update user ban status",
    });
  }
});



// ==================== ADMIN - SERVICES ====================

// Get all services
app.get('/admin/services', verifyAdmin, async (req, res) => {
  try {
    const result = await services
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).send(result);
  } catch (error) {
    console.error("Failed to fetch admin services:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch services",
    });
  }
});


// Delete service
app.delete('/admin/services/:id', verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid service ID",
      });
    }

    const result = await services.deleteOne({
      _id: new ObjectId(id),
    });

    if (result.deletedCount === 0) {
      return res.status(404).send({
        success: false,
        message: "Service not found",
      });
    }

    res.status(200).send({
      success: true,
      message: "Service deleted successfully",
    });
  } catch (error) {
    console.error("Failed to delete service:", error);

    res.status(500).send({
      success: false,
      message: "Failed to delete service",
    });
  }
});



// ==================== ADMIN - BOOKINGS ====================

// Get all bookings
app.get('/admin/bookings', verifyAdmin, async (req, res) => {
  try {
    const result = await bookings
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).send(result);
  } catch (error) {
    console.error("Failed to fetch admin bookings:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch bookings",
    });
  }
});


// Get single booking
app.get('/admin/bookings/:id', verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const booking = await bookings.findOne({
      _id: new ObjectId(id),
    });

    if (!booking) {
      return res.status(404).send({
        success: false,
        message: "Booking not found",
      });
    }

    res.status(200).send(booking);
  } catch (error) {
    console.error("Failed to fetch booking:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch booking",
    });
  }
});


// Admin can update booking status
app.patch('/admin/bookings/:id/status', verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};

    const allowedStatuses = [
      "requested",
      "accepted",
      "in-progress",
      "completed",
      "rejected",
      "cancelled",
    ];

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid booking ID",
      });
    }

    if (!allowedStatuses.includes(status)) {
      return res.status(400).send({
        success: false,
        message: "Invalid booking status",
      });
    }

    const booking = await bookings.findOne({ _id: new ObjectId(id) });

    if (!booking) {
      return res.status(404).send({
        success: false,
        message: "Booking not found",
      });
    }

    const transitionError = bookingTransitionError(
      booking.status || "requested",
      status
    );

    if (transitionError) {
      return res.status(409).send({
        success: false,
        message: transitionError,
      });
    }

    const result = await bookings.updateOne(
      {
        _id: new ObjectId(id),
      },
      {
        $set: {
          status,
          updatedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).send({
        success: false,
        message: "Booking not found",
      });
    }

    res.status(200).send({
      success: true,
      message: "Booking status updated successfully",
      status,
    });
  } catch (error) {
    console.error("Failed to update booking status:", error);

    res.status(500).send({
      success: false,
      message: "Failed to update booking status",
    });
  }
});



// ==================== ADMIN - PAYMENTS ====================

// Get all payments / transactions
app.get('/admin/payments', verifyAdmin, async (req, res) => {
  try {
    const result = await payments
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).send(result);
  } catch (error) {
    console.error("Failed to fetch admin payments:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch payments",
    });
  }
});


// Get single payment
app.get('/admin/payments/:id', verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid payment ID",
      });
    }

    const payment = await payments.findOne({
      _id: new ObjectId(id),
    });

    if (!payment) {
      return res.status(404).send({
        success: false,
        message: "Payment not found",
      });
    }

    res.status(200).send(payment);
  } catch (error) {
    console.error("Failed to fetch payment:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch payment",
    });
  }
});



// ==================== ADMIN - DASHBOARD ====================

app.get('/admin/dashboard', verifyAdmin, async (req, res) => {
  try {
    const [
      totalUsers,
      totalTechnicians,
      totalCustomers,
      totalServices,
      pendingServices,
      totalBookings,
      completedBookings,
      totalPayments,
      paidPayments,
    ] = await Promise.all([
      users.countDocuments({}),

      users.countDocuments({
        role: "technician",
      }),

      users.countDocuments({
        role: "customer",
      }),

      services.countDocuments({}),

      services.countDocuments({
        approvalStatus: "pending",
      }),

      bookings.countDocuments({}),

      bookings.countDocuments({
        status: "completed",
      }),

      payments.countDocuments({}),

      payments.countDocuments({
        status: "paid",
      }),
    ]);

    const revenueResult = await payments
      .aggregate([
        {
          $match: {
            status: "paid",
          },
        },
        {
          $group: {
            _id: null,
            totalAmount: {
              $sum: {
                $toDouble: "$amount",
              },
            },
          },
        },
      ])
      .toArray();

    const totalRevenue =
      revenueResult.length > 0
        ? revenueResult[0].totalAmount
        : 0;

    res.status(200).send({
      success: true,

      users: {
        total: totalUsers,
        technicians: totalTechnicians,
        customers: totalCustomers,
      },

      services: {
        total: totalServices,
        pending: pendingServices,
      },

      bookings: {
        total: totalBookings,
        completed: completedBookings,
      },

      payments: {
        total: totalPayments,
        paid: paidPayments,
        revenue: totalRevenue,
      },
    });
  } catch (error) {
    console.error("Failed to fetch admin dashboard:", error);

    res.status(500).send({
      success: false,
      message: "Failed to fetch admin dashboard",
    });
  }
});


if (!process.env.VERCEL) {
  app.listen(port, () => console.log(`Example app listening on port ${port}`));
}
export default app;