// Script untuk Load Sidebar Dinamis
async function loadSidebar() {

    const API = ''; // Sesuaikan path route Anda
    const token = localStorage.getItem('token');
    
    // Element container sidebar
    const sidebarContainer = document.querySelector('.list-group-flush');
    if (!sidebarContainer) return;

    try {
        const res = await fetch(`${API}/auth/menus`, {
            headers: { Authorization: 'Bearer ' + token }
        });
        const menus = await res.json();

        // Dapatkan nama file halaman saat ini (contoh: dashboard.html)
        const currentPage = window.location.pathname.split("/").pop();

        let html = '';

        menus.forEach(menu => {
            // Cek apakah menu ini adalah halaman yang sedang dibuka
            const isActive = currentPage === menu.link ? 'active' : '';
            
            html += `
                <a href="${menu.link}" class="list-group-item list-group-item-action ${isActive}">
                    <i class="${menu.icon} me-2"></i> ${menu.label}
                </a>
            `;
        });

        // Tambahkan Tombol Logout (Static) di paling bawah
        html += `
            <a href="#" onclick="logout()" class="list-group-item list-group-item-action text-danger mt-3">
                <i class="fas fa-sign-out-alt me-2"></i> Logout
            </a>
        `;

        sidebarContainer.innerHTML = html;

    } catch (error) {
        console.error('Gagal memuat menu:', error);
        sidebarContainer.innerHTML = '<div class="text-danger p-3">Gagal memuat menu.</div>';
    }
}

// Panggil fungsi saat halaman dimuat
document.addEventListener('DOMContentLoaded', loadSidebar);

// Fungsi Logout (jika belum ada di file terpisah)
function logout() {
    localStorage.removeItem('token');
    localStorage.removeItem('role');
    location.href = 'index.html'; // atau login.html
}