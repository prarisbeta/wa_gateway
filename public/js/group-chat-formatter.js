// group-chat-formatter.js
class GroupChatFormatter {
    constructor() {
        this.currentSender = null;
        this.messageGroups = [];
        this.currentGroup = null;
    }

    /**
     * Format pesan group untuk ditampilkan dengan pengelompokan
     * @param {Array} messages - Array pesan dari database
     * @returns {Array} - Array pesan yang sudah diformat
     */
    formatGroupMessages(messages) {
        this.messageGroups = [];
        this.currentGroup = null;
        
        messages.forEach((msg, index) => {
            // Ekstrak nama pengirim dari pesan group
            const senderInfo = this.extractSenderInfo(msg);
            
            // Jika ini pesan pertama atau pengirim berbeda
            if (!this.currentGroup || this.currentGroup.sender !== senderInfo.sender) {
                // Simpan group sebelumnya
                if (this.currentGroup) {
                    this.messageGroups.push(this.currentGroup);
                }
                
                // Buat group baru
                this.currentGroup = {
                    sender: senderInfo.sender,
                    senderNumber: senderInfo.senderNumber,
                    messages: [{
                        ...msg,
                        displayText: this.cleanMessageText(msg.message, senderInfo.sender)
                    }],
                    time: msg.created_at,
                    avatar: this.getAvatarUrl(senderInfo.sender),
                    count: 1
                };
            } else {
                // Masih pengirim yang sama, tambahkan ke group
                this.currentGroup.messages.push({
                    ...msg,
                    displayText: this.cleanMessageText(msg.message, senderInfo.sender)
                });
                this.currentGroup.count++;
                // Update waktu ke yang terbaru
                this.currentGroup.time = msg.created_at;
            }
            
            // Jika ini pesan terakhir, push group terakhir
            if (index === messages.length - 1 && this.currentGroup) {
                this.messageGroups.push(this.currentGroup);
            }
        });
        
        return this.messageGroups;
    }

    /**
     * Ekstrak informasi pengirim dari pesan group
     */
    extractSenderInfo(msg) {
        let sender = 'System';
        let senderNumber = '';
        
        // Cek apakah ini pesan system (notifikasi)
        if (msg.message && msg.message.includes('pesan otomatis dari sistem')) {
            sender = '📢 System';
            return { sender, senderNumber: msg.recipient_number };
        }
        
        // Format pesan group biasanya: "Nama Pengirim: Pesan"
        if (msg.message && msg.message.includes(':')) {
            const parts = msg.message.split(':');
            sender = parts[0].trim();
            // Jika sender mengandung nomor, bersihkan
            sender = sender.replace(/\+?\d+/g, '').trim() || 'Unknown';
            
            // Hapus format [Nama] jika ada
            sender = sender.replace(/^\[|\]$/g, '');
        }
        
        // Untuk pesan inbound dari group, coba ambil dari contact_name
        if (msg.direction === 'inbound' && msg.contact_name) {
            sender = msg.contact_name;
        }
        
        // Jika sender masih kosong atau hanya angka
        if (!sender || /^\d+$/.test(sender)) {
            sender = 'Anggota Grup';
        }
        
        return { sender, senderNumber: msg.recipient_number };
    }

    /**
     * Bersihkan teks pesan dari nama pengirim
     */
    cleanMessageText(text, sender) {
        if (!text) return text;
        
        // Hapus "Nama Pengirim: " dari awal pesan
        const patterns = [
            new RegExp(`^\\[?${sender}\\]?:\\s*`, 'i'),
            /^\[?[^\]]+\]?:\s*/ // Hapus apapun sampai dengan : dan spasi
        ];
        
        for (const pattern of patterns) {
            text = text.replace(pattern, '');
        }
        
        return text;
    }

    /**
     * Dapatkan URL avatar berdasarkan nama
     */
    getAvatarUrl(sender) {
        // Bersihkan nama dari emoji dan karakter khusus
        const cleanName = sender.replace(/[^\w\s]/g, '').trim() || 'User';
        return `https://ui-avatars.com/api/?name=${encodeURIComponent(cleanName)}&background=random&length=1&bold=true&font-size=0.40`;
    }

    /**
     * Render HTML untuk group chat
     */
    renderGroupChat(messages, containerId, options = {}) {
        const formattedMessages = this.formatGroupMessages(messages);
        const container = typeof containerId === 'string' ? 
            document.getElementById(containerId) : containerId;
        
        if (!container) return;
        
        let html = '';
        formattedMessages.forEach(group => {
            const time = this.formatTime(group.time);
            const messageCount = group.messages.length > 1 ? 
                `<span class="message-count-badge">${group.messages.length}</span>` : '';
            
            html += `
                <div class="group-message-container">
                    <div class="group-sender-header">
                        <img src="${group.avatar}" alt="${group.sender}" class="sender-avatar" 
                             onerror="this.src='https://ui-avatars.com/api/?name=User&background=random'"
                             loading="lazy">
                        <div class="sender-info">
                            <span class="sender-name">${group.sender}</span>
                            ${messageCount}
                            <span class="message-time">${time}</span>
                        </div>
                    </div>
                    <div class="group-messages">
            `;
            
            // Tampilkan semua pesan dalam group
            group.messages.forEach(msg => {
                const msgTime = this.formatTime(msg.created_at, true);
                const mediaIcon = msg.file_path ? '📎' : '';
                const messageClass = msg.direction === 'outbound' ? 'outbound' : 'inbound';
                const displayText = msg.displayText || msg.message || '';
                
                html += `
                    <div class="group-message ${messageClass}">
                        <span class="message-badge">${msgTime}</span>
                        <div class="message-content">
                            ${mediaIcon} ${this.linkify(displayText)}
                            ${msg.file_path ? this.renderFileAttachment(msg.file_path) : ''}
                        </div>
                    </div>
                `;
            });
            
            html += `
                    </div>
                </div>
            `;
        });
        
        // Jika tidak ada pesan
        if (formattedMessages.length === 0) {
            html = `
                <div class="empty-chat-message">
                    <i class="fas fa-comments"></i>
                    <p>Belum ada pesan di grup ini</p>
                </div>
            `;
        }
        
        container.innerHTML = html;
        
        if (options.autoScroll !== false) {
            this.scrollToBottom(container);
        }
    }

    /**
     * Render attachment file
     */
    renderFileAttachment(filePath) {
        const fileName = filePath.split('/').pop();
        const isImage = /\.(jpg|jpeg|png|gif|webp)$/i.test(fileName);
        
        if (isImage) {
            return `<br><img src="${filePath}" class="chat-image-attachment" onclick="window.open('${filePath}')">`;
        } else {
            return `
                <div class="file-attachment" onclick="window.open('${filePath}')">
                    <i class="fas fa-file-alt"></i>
                    <span>${fileName}</span>
                </div>
            `;
        }
    }

    /**
     * Format waktu
     */
    formatTime(timestamp, short = false) {
        const date = new Date(timestamp);
        const now = new Date();
        const diff = now - date;
        
        if (short) {
            return date.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        }
        
        if (diff < 24 * 60 * 60 * 1000) {
            // Hari ini
            return date.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        } else if (diff < 7 * 24 * 60 * 60 * 1000) {
            // Kurang dari seminggu
            return date.toLocaleDateString('id-ID', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
        } else {
            return date.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
        }
    }

    /**
     * Convert URL menjadi link
     */
    linkify(text) {
        if (!text) return text;
        const urlRegex = /(https?:\/\/[^\s]+)/g;
        return text.replace(urlRegex, url => 
            `<a href="${url}" target="_blank" class="message-link" rel="noopener noreferrer">${url}</a>`
        );
    }

    /**
     * Scroll ke bawah container
     */
    scrollToBottom(container) {
        setTimeout(() => {
            if (container) {
                container.scrollTop = container.scrollHeight;
            }
        }, 100);
    }
}

// Export untuk digunakan di module
if (typeof module !== 'undefined' && module.exports) {
    module.exports = GroupChatFormatter;
}