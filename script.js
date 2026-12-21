
"use strict";

document.addEventListener("DOMContentLoaded", () => {
  // ===== FOOTER YEAR =====
  const yearElement = document.getElementById("year");

  if (yearElement) {
    yearElement.textContent = new Date().getFullYear();
  }

  // ===== MOBILE NAVIGATION =====
  const menuToggle = document.getElementById("menuToggle");
  const mainNav = document.getElementById("mainNav");

  if (menuToggle && mainNav) {
    menuToggle.addEventListener("click", () => {
      mainNav.classList.toggle("open");

      const expanded = mainNav.classList.contains("open");
      menuToggle.setAttribute("aria-expanded", String(expanded));
    });

    mainNav.querySelectorAll("a").forEach(link => {
      link.addEventListener("click", () => {
        mainNav.classList.remove("open");
        menuToggle.setAttribute("aria-expanded", "false");
      });
    });
  }

  // ===== CONTACT FORM =====
  const contactForm = document.getElementById("contactForm");

  if (contactForm) {
    contactForm.addEventListener("submit", event => {
      event.preventDefault();

      const name = document.getElementById("name")?.value.trim();
      const phone = document.getElementById("phone")?.value.trim();
      const message = document.getElementById("message")?.value.trim();

      if (!name || !phone || !message) {
        alert("Please complete all fields.");
        return;
      }

      const whatsappMessage =
        `ASIF Website Enquiry\n\n` +
        `Name: ${name}\n` +
        `Phone: ${phone}\n` +
        `Message: ${message}`;

      const whatsappURL =
        "https://wa.me/237694889703?text=" +
        encodeURIComponent(whatsappMessage);

      window.open(whatsappURL, "_blank", "noopener");
    });
  }

  // ===== MEDIA STORAGE =====
  const STORAGE_KEYS = {
    posts: "asif_posts",
    images: "asif_images"
  };

  function readStorage(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || "[]");
    } catch {
      return [];
    }
  }

  function saveStorage(key, data) {
    try {
      localStorage.setItem(key, JSON.stringify(data));
      return true;
    } catch (error) {
      alert("Storage is full or unavailable. Please use a smaller file.");
      return false;
    }
  }

  // ===== POSTS =====
  const postForm = document.getElementById("postForm");
  const postsFeed = document.getElementById("postsFeed");

  function loadPosts() {
    if (!postsFeed) return;

    const posts = readStorage(STORAGE_KEYS.posts);
    postsFeed.replaceChildren();

    if (!posts.length) {
      const emptyMessage = document.createElement("p");
      emptyMessage.textContent = "No posts have been published yet.";
      postsFeed.appendChild(emptyMessage);
      return;
    }

    posts.slice().reverse().forEach(post => {
      const article = document.createElement("article");
      article.className = "media-item";

      const heading = document.createElement("h3");
      heading.textContent = post.title || "ASIF Update";

      const author = document.createElement("p");
      author.textContent = `By ${post.author || "ASIF"}`;

      const body = document.createElement("p");
      body.textContent = post.body || "";

      const date = document.createElement("small");
      date.textContent = post.date || "";

      article.append(heading, author, body, date);
      postsFeed.appendChild(article);
    });
  }

  if (postForm) {
    postForm.addEventListener("submit", event => {
      event.preventDefault();

      const title = document.getElementById("postTitle")?.value.trim();
      const author = document.getElementById("postAuthor")?.value.trim();
      const body = document.getElementById("postBody")?.value.trim();

      if (!title || !body) {
        alert("Please enter a post title and content.");
        return;
      }

      const posts = readStorage(STORAGE_KEYS.posts);

      posts.push({
        title,
        author: author || "ASIF",
        body,
        date: new Date().toLocaleString()
      });

      if (saveStorage(STORAGE_KEYS.posts, posts)) {
        postForm.reset();
        loadPosts();
        alert("Post saved on this device.");
      }
    });
  }

  loadPosts();

  // ===== IMAGE UPLOADS =====
  const imageUploadForm = document.getElementById("imageUploadForm");
  const uploadedImagesGrid = document.getElementById("uploadedImagesGrid");

  function loadImages() {
    if (!uploadedImagesGrid) return;

    const images = readStorage(STORAGE_KEYS.images);
    uploadedImagesGrid.replaceChildren();

    images.forEach(item => {
      const card = document.createElement("div");
      card.className = "media-item";

      const image = document.createElement("img");
      image.src = item.data;
      image.alt = item.caption || "ASIF gallery image";

      const caption = document.createElement("p");
      caption.textContent = item.caption || "ASIF Gallery";

      card.append(image, caption);
      uploadedImagesGrid.appendChild(card);
    });
  }

  if (imageUploadForm) {
    imageUploadForm.addEventListener("submit", event => {
      event.preventDefault();

      const fileInput = document.getElementById("imageFile");
      const captionInput = document.getElementById("imageCaption");
      const file = fileInput?.files?.[0];

      if (!file) {
        alert("Please select an image.");
        return;
      }

      if (!file.type.startsWith("image/")) {
        alert("Please select a valid image.");
        return;
      }

      if (file.size > 2 * 1024 * 1024) {
        alert("Please choose an image smaller than 2 MB.");
        return;
      }

      const reader = new FileReader();

      reader.onload = () => {
        const images = readStorage(STORAGE_KEYS.images);

        images.push({
          data: reader.result,
          caption: captionInput?.value.trim() || "ASIF Gallery"
        });

        if (saveStorage(STORAGE_KEYS.images, images)) {
          imageUploadForm.reset();
          loadImages();
          alert("Image saved on this device.");
        }
      };

      reader.onerror = () => {
        alert("The image could not be read.");
      };

      reader.readAsDataURL(file);
    });
  }

  loadImages();

  // ===== VIDEO PREVIEW =====
  const videoUploadForm = document.getElementById("videoUploadForm");
  const uploadedVideosGrid = document.getElementById("uploadedVideosGrid");

  if (videoUploadForm && uploadedVideosGrid) {
    videoUploadForm.addEventListener("submit", event => {
      event.preventDefault();

      const fileInput = document.getElementById("videoFile");
      const captionInput = document.getElementById("videoCaption");
      const file = fileInput?.files?.[0];

      if (!file) {
        alert("Please select a video.");
        return;
      }

      if (!file.type.startsWith("video/")) {
        alert("Please select a valid video.");
        return;
      }

      if (file.size > 20 * 1024 * 1024) {
        alert("Please choose a video smaller than 20 MB.");
        return;
      }

      const card = document.createElement("div");
      card.className = "media-item";

      const video = document.createElement("video");
      video.src = URL.createObjectURL(file);
      video.controls = true;
      video.preload = "metadata";

      const caption = document.createElement("p");
      caption.textContent = captionInput?.value.trim() || "ASIF Video";

      card.append(video, caption);
      uploadedVideosGrid.appendChild(card);

      videoUploadForm.reset();
      alert("Video preview added on this device. It is not yet shared online.");
    });
  }
});
