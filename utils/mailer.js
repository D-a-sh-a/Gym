const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: 'gym.magistr@gmail.com',
        pass: 'lrpi tlmd nzfh fuvr'
    }
});

exports.sendMail = async (to, subject, htmlContent, attachments = []) => {
    try {
        await transporter.sendMail({
            from: '"GYM" <gym.magistr@gmail.com>',
            to: to,
            subject: subject,
            html: htmlContent,
            attachments: attachments
        });
        console.log(`📧 Лист відправлено на ${to}`);
    } catch (error) {
        console.error("Помилка відправки пошти:", error);
    }
};