import type { Express } from "express";
import { createServer, type Server } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { storage } from "./storage";
import { insertMessageSchema, insertUserSchema } from "@shared/schema";
import { z } from "zod";
import multer from "multer";
import path from "path";
import fs from "fs";

interface ClientInfo {
  userId?: string;
  ws: WebSocket;
}

// Configure multer for file uploads
const uploadDir = path.join(process.cwd(), 'public', 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage_multer = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({ 
  storage: storage_multer,
  limits: {
    fileSize: 50 * 1024 * 1024 // 50MB limit
  },
  fileFilter: (req, file, cb) => {
    // Allow images, videos, audio, documents
    const allowedTypes = /jpeg|jpg|png|gif|webp|mp4|mov|avi|mp3|wav|pdf|doc|docx|txt|zip|rar/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    
    if (extname && mimetype) {
      return cb(null, true);
    } else {
      cb(new Error('Unsupported file type'));
    }
  }
});

export async function registerRoutes(app: Express): Promise<Server> {
  const httpServer = createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  
  const clients = new Map<WebSocket, ClientInfo>();

  // File upload endpoint
  app.post("/api/upload", upload.array('files', 10), (req, res) => {
    try {
      if (!req.files || !Array.isArray(req.files)) {
        return res.status(400).json({ error: "No files uploaded" });
      }

      const fileInfos = req.files.map(file => ({
        filename: file.filename,
        originalName: file.originalname,
        size: file.size,
        mimetype: file.mimetype,
        url: `/uploads/${file.filename}`
      }));

      res.json({ files: fileInfos });
    } catch (error) {
      res.status(500).json({ error: "File upload failed" });
    }
  });

  // API Routes
  app.get("/api/users", async (req, res) => {
    try {
      const users = await storage.getAllUsers();
      res.json(users);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch users" });
    }
  });

  app.post("/api/users", async (req, res) => {
    try {
      const userData = insertUserSchema.parse(req.body);
      const user = await storage.createUser(userData);
      res.json(user);
    } catch (error) {
      res.status(500).json({ error: "Failed to create user" });
    }
  });

  app.delete("/api/clear", async (req, res) => {
    try {
      await storage.clearAll();
      res.json({ message: "All data cleared" });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear data" });
    }
  });

  app.get("/api/messages", async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;
      const chatType = (req.query.chatType as string) || "general";
      const userId = req.query.userId as string;
      const messages = await storage.getMessages(limit, chatType, userId);
      res.json(messages);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch messages" });
    }
  });

  app.post("/api/messages", async (req, res) => {
    try {
      const messageData = insertMessageSchema.parse(req.body);
      const isAiActive = req.body.isAiActive !== false; // Default to true for backwards compatibility
      const chatType = messageData.chatType || "general";
      const message = await storage.createMessage(messageData);
      
      const messageWithUser = {
        ...message,
        user: message.userId ? await storage.getUser(message.userId) : undefined,
      };

      // Broadcast user message to all clients immediately
      broadcast({
        type: "message",
        data: messageWithUser,
      });

      // Return HTTP response immediately so UI updates
      res.json(messageWithUser);

      // Determine if AI should respond based on chat type and activation status
      const shouldCallAI = !messageData.isAI && (
        (chatType === "private") || // Always respond in private chats
        (chatType === "general" && isAiActive) // Respond in general chat only if AI is active
      );
      
      // Process AI response asynchronously after sending HTTP response
      if (shouldCallAI) {
        setImmediate(async () => {
          try {
            const aiResponse = await callQwenAPI(messageData.content, messageWithUser);
            const aiMessage = await storage.createMessage({
              content: aiResponse,
              userId: undefined,
              isAI: true,
              isTyping: false,
              chatType: messageData.chatType,
              privateChatUserId: messageData.privateChatUserId,
            });

            // Broadcast AI message to all clients
            const aiMessageWithUser = {
              ...aiMessage,
              user: undefined,
            };
            
            broadcast({
              type: "message",
              data: aiMessageWithUser,
            });
          } catch (aiError) {
            console.error("Error generating AI response:", aiError);
          }
        });
      }
    } catch (error) {
      console.error("Error creating message:", error);
      res.status(500).json({ error: "Failed to create message" });
    }
  });

  // WebSocket handling
  wss.on('connection', (ws) => {
    clients.set(ws, { ws });

    ws.on('message', async (data) => {
      try {
        const message = JSON.parse(data.toString());
        const clientInfo = clients.get(ws);

        switch (message.type) {
          case 'auth':
            if (clientInfo) {
              clientInfo.userId = message.userId;
              await storage.updateUserOnlineStatus(message.userId, true);
              
              // Broadcast user online status
              broadcast({
                type: "user_status",
                data: { userId: message.userId, isOnline: true },
              });
            }
            break;

          case 'typing':
            if (clientInfo?.userId) {
              await storage.updateMessageTyping(clientInfo.userId, message.isTyping);
              
              // Broadcast typing status to other clients
              broadcastToOthers(ws, {
                type: "typing",
                data: { 
                  userId: clientInfo.userId, 
                  isTyping: message.isTyping,
                  user: await storage.getUser(clientInfo.userId)
                },
              });
            }
            break;
        }
      } catch (error) {
        console.error("WebSocket message error:", error);
      }
    });

    ws.on('close', async () => {
      const clientInfo = clients.get(ws);
      if (clientInfo?.userId) {
        await storage.updateUserOnlineStatus(clientInfo.userId, false);
        
        // Broadcast user offline status
        broadcast({
          type: "user_status",
          data: { userId: clientInfo.userId, isOnline: false },
        });
      }
      clients.delete(ws);
    });
  });

  function broadcast(message: any) {
    clients.forEach((clientInfo) => {
      if (clientInfo.ws.readyState === WebSocket.OPEN) {
        clientInfo.ws.send(JSON.stringify(message));
      }
    });
  }

  function broadcastToOthers(sender: WebSocket, message: any) {
    clients.forEach((clientInfo, ws) => {
      if (ws !== sender && clientInfo.ws.readyState === WebSocket.OPEN) {
        clientInfo.ws.send(JSON.stringify(message));
      }
    });
  }

  async function callQwenAPI(prompt: string, message?: any): Promise<string> {
    try {
      const apiKey = process.env.OPENROUTER_API_KEY || "";
      
      if (!apiKey) {
        return "Извините, но я не настроен для ответов прямо сейчас. Пожалуйста, обратитесь к администратору по поводу конфигурации API ключа.";
      }

      // Clean the prompt by removing @ai mentions
      const cleanPrompt = prompt.replace(/@ai\s*/gi, '').trim();
      
      // Check if message contains images
      const hasImages = message?.attachments?.some((attachment: string, index: number) => {
        const fileType = message.attachmentTypes?.[index] || '';
        return fileType.startsWith('image/');
      });

      // Use vision model for images, text model for everything else
      if (hasImages) {
        console.log('Using Qwen Vision API for image analysis');
        return await callQwenVisionAPI(cleanPrompt, message);
      } else {
        console.log('Using Qwen Text API for text response');
        return await callQwenTextAPI(cleanPrompt, message);
      }

    } catch (error) {
      console.error("OpenRouter API error:", error);
      return "У меня сейчас технические трудности. Попробуйте через момент, или свяжитесь с командой напрямую, если это срочно.";
    }
  }

  async function callQwenTextAPI(prompt: string, message?: any): Promise<string> {
    try {
      const apiKey = process.env.OPENROUTER_API_KEY || "";
      
      // Add file information to the prompt if files are attached (non-images)
      let enhancedPrompt = prompt;
      if (message && message.attachments && message.attachments.length > 0) {
        const fileInfos = await Promise.all(message.attachments.map(async (attachment: string, index: number) => {
          const fileName = message.attachmentNames?.[index] || 'файл';
          const fileType = message.attachmentTypes?.[index] || 'неизвестный тип';
          
          let fileDescription = '';
          let fileContent = '';
          
          if (fileType.startsWith('image/')) {
            return null; // Skip images, they're handled by vision model
          } else if (fileType.startsWith('video/')) {
            fileDescription = `видеофайл "${fileName}" (${fileType})`;
          } else if (fileType.startsWith('audio/')) {
            fileDescription = `аудиофайл "${fileName}" (${fileType})`;
          } else if (fileType.includes('pdf')) {
            fileDescription = `PDF документ "${fileName}"`;
          } else if (fileType.includes('doc')) {
            fileDescription = `документ Word "${fileName}"`;
          } else if (fileType.includes('text') || fileType === 'text/plain') {
            fileDescription = `текстовый файл "${fileName}"`;
            
            // Try to read text file content
            try {
              const filePath = path.join(process.cwd(), 'public', attachment);
              if (fs.existsSync(filePath)) {
                const content = fs.readFileSync(filePath, 'utf-8');
                if (content.length <= 2000) { // Limit content length
                  fileContent = `\n[Содержимое файла "${fileName}":\n${content}\n]`;
                } else {
                  fileContent = `\n[Содержимое файла "${fileName}" (первые 2000 символов):\n${content.substring(0, 2000)}...\n]`;
                }
              }
            } catch (error) {
              console.error('Error reading text file:', error);
            }
          } else {
            fileDescription = `файл "${fileName}" (${fileType})`;
          }
          
          return fileDescription + fileContent;
        }));
        
        const validFileInfos = fileInfos.filter(info => info !== null);
        if (validFileInfos.length > 0) {
          enhancedPrompt = `${prompt}\n\n[К сообщению прикреплены файлы: ${validFileInfos.join(', ')}. Пользователь может ссылаться на эти файлы в своём сообщении.]`;
        }
      }
      
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'http://localhost:5000',
          'X-Title': 'BMGBRAND Chat'
        },
        body: JSON.stringify({
          model: 'qwen/qwen-2.5-72b-instruct',
          messages: [
            {
              role: 'system',
              content: 'Вы - Booomerangs AI, полезный помощник, интегрированный в приложение командного чата BMGBRAND Chat. Предоставляйте краткие, профессиональные ответы, подходящие для рабочей среды. Отвечайте кратко и по существу, если не просят подробных объяснений. Отвечайте на русском языке.'
            },
            {
              role: 'user',
              content: enhancedPrompt
            }
          ],
          max_tokens: 500,
          temperature: 0.7,
          stream: false
        })
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`OpenRouter Text API error: ${response.status} - ${errorText}`);
        throw new Error(`OpenRouter Text API error: ${response.status}`);
      }

      const data = await response.json();
      return data.choices?.[0]?.message?.content || "Извините, я не смог обработать ваш запрос прямо сейчас. Попробуйте ещё раз.";

    } catch (error) {
      console.error("OpenRouter Text API error:", error);
      throw error;
    }
  }

  async function callQwenVisionAPI(prompt: string, message?: any): Promise<string> {
    try {
      const apiKey = process.env.OPENROUTER_API_KEY || "";
      
      // Build vision content with images and text
      const content = [];
      
      // Add text prompt
      if (prompt) {
        content.push({
          type: "text",
          text: prompt
        });
      }
      
      // Add images
      if (message?.attachments) {
        for (let i = 0; i < message.attachments.length; i++) {
          const attachment = message.attachments[i];
          const fileType = message.attachmentTypes?.[i] || '';
          const fileName = message.attachmentNames?.[i] || 'изображение';
          
          if (fileType.startsWith('image/')) {
            try {
              // Read image file and convert to base64
              const imagePath = path.join(process.cwd(), 'public', attachment);
              if (fs.existsSync(imagePath)) {
                const imageBuffer = fs.readFileSync(imagePath);
                const base64Image = imageBuffer.toString('base64');
                const mimeType = fileType;
                
                content.push({
                  type: "image_url",
                  image_url: {
                    url: `data:${mimeType};base64,${base64Image}`
                  }
                });
              } else {
                console.error(`Image file not found: ${imagePath}`);
                content.push({
                  type: "text",
                  text: `[Изображение "${fileName}" недоступно]`
                });
              }
            } catch (error) {
              console.error('Error reading image file:', error);
            }
          }
        }
      }
      
      // Add file information for non-images
      const nonImageFiles = message?.attachments?.filter((attachment: string, index: number) => {
        const fileType = message.attachmentTypes?.[index] || '';
        return !fileType.startsWith('image/');
      });
      
      if (nonImageFiles && nonImageFiles.length > 0) {
        const fileDescriptions = nonImageFiles.map((attachment: string, originalIndex: number) => {
          // Find original index
          const actualIndex = message.attachments.indexOf(attachment);
          const fileName = message.attachmentNames?.[actualIndex] || 'файл';
          const fileType = message.attachmentTypes?.[actualIndex] || 'неизвестный тип';
          
          if (fileType.startsWith('video/')) {
            return `видеофайл "${fileName}"`;
          } else if (fileType.startsWith('audio/')) {
            return `аудиофайл "${fileName}"`;
          } else if (fileType.includes('pdf')) {
            return `PDF документ "${fileName}"`;
          } else if (fileType.includes('doc')) {
            return `документ Word "${fileName}"`;
          } else {
            return `файл "${fileName}" (${fileType})`;
          }
        });
        
        content.push({
          type: "text",
          text: `\n\n[Также прикреплены файлы: ${fileDescriptions.join(', ')}]`
        });
      }
      
      console.log('Vision API request content:', JSON.stringify(content, null, 2));
      
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'http://localhost:5000',
          'X-Title': 'BMGBRAND Chat Vision'
        },
        body: JSON.stringify({
          model: 'qwen/qwen2.5-vl-72b-instruct:free',
          messages: [
            {
              role: 'system',
              content: 'Вы - Booomerangs AI Vision, визуальный помощник в приложении командного чата BMGBRAND Chat. Анализируйте изображения детально и предоставляйте полезные, профессиональные ответы. Распознавайте текст, объекты, документы. Отвечайте на русском языке кратко и по существу.'
            },
            {
              role: 'user',
              content: content
            }
          ],
          max_tokens: 800,
          temperature: 0.3,
          stream: false
        })
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`OpenRouter Vision API error: ${response.status} - ${errorText}`);
        
        // Fallback to text model if vision fails
        return await callQwenTextAPI(`${prompt}\n\n[Примечание: Изображения были прикреплены, но временно недоступны для анализа. Отвечаю на основе текста.]`, message);
      }

      const data = await response.json();
      return data.choices?.[0]?.message?.content || "Извините, я не смог проанализировать изображения прямо сейчас. Попробуйте ещё раз.";

    } catch (error) {
      console.error("OpenRouter Vision API error:", error);
      
      // Fallback to text model
      return await callQwenTextAPI(`${prompt}\n\n[Примечание: Изображения были прикреплены, но временно недоступны для анализа. Отвечаю на основе текста.]`, message);
    }
  }

  return httpServer;
}
